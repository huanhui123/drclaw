import express from 'express';
import {
  addProfile,
  connectActive,
  connectProfile,
  deleteProfile,
  disconnectHiddify,
  getLogs,
  getNodes,
  getStatus,
  setNode,
  testNodes,
} from '../hiddify/manager.js';

const router = express.Router();

function fail(res, error) {
  const message = error?.message || 'Hiddify operation failed';
  const status = message.includes('未内置 hiddify-core') ? 503 : 400;
  res.status(status).json({ error: message });
}

router.get('/status', async (req, res) => {
  try {
    res.json(await getStatus());
  } catch (error) {
    fail(res, error);
  }
});

router.get('/logs', async (req, res) => {
  try {
    res.json(await getLogs());
  } catch (error) {
    fail(res, error);
  }
});

router.post('/profiles', async (req, res) => {
  try {
    const { name, content, filename } = req.body || {};
    if (typeof content !== 'string' || !content.trim()) {
      return res.status(400).json({ error: '配置内容不能为空' });
    }
    const profile = await addProfile({ name, content, filename });
    res.json({ success: true, profile, status: await getStatus() });
  } catch (error) {
    fail(res, error);
  }
});

router.delete('/profiles/:id', async (req, res) => {
  try {
    await deleteProfile(req.params.id);
    res.json({ success: true, status: await getStatus() });
  } catch (error) {
    fail(res, error);
  }
});

router.post('/profiles/:id/connect', async (req, res) => {
  try {
    const status = await connectProfile(req.params.id);
    res.json({ success: true, status });
  } catch (error) {
    fail(res, error);
  }
});

router.post('/connect', async (req, res) => {
  try {
    const status = await connectActive();
    res.json({ success: true, status });
  } catch (error) {
    fail(res, error);
  }
});

router.post('/disconnect', async (req, res) => {
  try {
    const status = await disconnectHiddify();
    res.json({ success: true, status });
  } catch (error) {
    fail(res, error);
  }
});

router.get('/nodes', async (req, res) => {
  try {
    res.json(await getNodes());
  } catch (error) {
    fail(res, error);
  }
});

router.put('/node', async (req, res) => {
  try {
    const name = req.body?.name;
    const data = await setNode(name);
    res.json({ success: true, ...data });
  } catch (error) {
    fail(res, error);
  }
});

router.post('/nodes/test', async (req, res) => {
  try {
    const names = Array.isArray(req.body?.names) ? req.body.names : [];
    const results = await testNodes(names);
    res.json({ success: true, results });
  } catch (error) {
    fail(res, error);
  }
});

export default router;
