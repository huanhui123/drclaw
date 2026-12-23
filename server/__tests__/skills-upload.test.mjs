import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import fs from 'fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';

let tempRoot;
let bundledDir;
let userDir;
let server;
let baseUrl;

async function makeSkill(dir, body = 'body') {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${path.basename(dir)}\ndescription: ${body}\n---\n${body}\n`);
}

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(fs.realpathSync(os.tmpdir()), 'skills-upload-'));
  bundledDir = path.join(tempRoot, 'app', 'skills');
  await makeSkill(path.join(bundledDir, 'shipped-a'));
  userDir = path.join(tempRoot, 'home', '.dr-claw', 'skills');
  process.env.DR_CLAW_USER_SKILLS_DIR = userDir;
  process.env.DATABASE_PATH = path.join(tempRoot, 'db', 'auth.db');

  vi.resetModules();
  vi.doMock('../utils/skillRoots.js', async (importOriginal) => ({
    ...(await importOriginal()),
    BUNDLED_SKILLS_DIR: bundledDir,
  }));
  const database = await import('../database/db.js');
  await database.initializeDatabase();
  database.userDb.createUser('alice', 'x');
  const { default: skillsRoutes } = await import('../routes/skills.js');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 1 }; next(); });
  app.use('/api/skills', skillsRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/skills`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  vi.doUnmock('../utils/skillRoots.js');
  delete process.env.DR_CLAW_USER_SKILLS_DIR;
  delete process.env.DATABASE_PATH;
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
});

async function upload(files) {
  const form = new FormData();
  for (const file of files) {
    form.append('files', new Blob([file.content]), file.name);
  }
  form.append('paths', JSON.stringify(files.map((file) => file.path)));
  const res = await fetch(`${baseUrl}/upload`, { method: 'POST', body: form });
  return { status: res.status, body: await res.json() };
}

describe('POST /api/skills/upload', () => {
  it('imports a skill zip package', async () => {
    const zip = new AdmZip();
    zip.addFile('my-skill/SKILL.md', Buffer.from('---\nname: my-skill\ndescription: demo\n---\n# hi\n'));
    zip.addFile('my-skill/scripts/run.py', Buffer.from('print(1)\n'));

    const result = await upload([
      { name: 'my-skill.zip', path: 'my-skill.zip', content: zip.toBuffer() },
    ]);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ imported: ['my-skill'], skipped: [], errors: [] });
    await access(path.join(userDir, 'my-skill', 'SKILL.md'));
    await access(path.join(userDir, 'my-skill', 'scripts', 'run.py'));

    // The imported skill must appear in the defaults state so the UI can show its switch.
    const defaults = await (await fetch(`${baseUrl}/defaults`)).json();
    expect(defaults.skills.find((state) => state.name === 'my-skill')).toMatchObject({
      enabled: true,
      userSkill: true,
    });
  });

  it('imports a dragged skill folder and skips names that already exist', async () => {
    const files = [
      { name: 'SKILL.md', path: 'folder-skill/SKILL.md', content: '---\nname: folder-skill\n---\nbody\n' },
      { name: 'notes.md', path: 'folder-skill/docs/notes.md', content: 'hello\n' },
    ];
    const first = await upload(files);
    expect(first.status).toBe(200);
    expect(first.body.imported).toEqual(['folder-skill']);
    expect(first.body.errors).toEqual([]);
    await access(path.join(userDir, 'folder-skill', 'docs', 'notes.md'));

    const second = await upload(files);
    expect(second.body.skipped).toEqual(['folder-skill']);
  });

  it('imports every skill inside a dropped parent folder', async () => {
    const result = await upload([
      { name: 'SKILL.md', path: 'pack/skill-one/SKILL.md', content: '---\nname: skill-one\n---\nbody\n' },
      { name: 'SKILL.md', path: 'pack/skill-two/SKILL.md', content: '---\nname: skill-two\n---\nbody\n' },
    ]);
    expect(result.status).toBe(200);
    expect([...result.body.imported].sort()).toEqual(['skill-one', 'skill-two']);
  });

  it('rejects paths that try to escape', async () => {
    const result = await upload([
      { name: 'SKILL.md', path: '../evil/SKILL.md', content: '---\nname: evil\n---\nbody\n' },
    ]);
    expect(result.status).toBe(400);
  });
});
