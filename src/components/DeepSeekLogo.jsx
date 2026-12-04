import React from 'react';
import { useTheme } from '../contexts/ThemeContext';

const DeepSeekLogo = ({ className = 'w-5 h-5' }) => {
  const { isDarkMode } = useTheme();
  const stroke = isDarkMode ? '#93A9FF' : '#4D6BFE';

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect
        x="2.5"
        y="2.5"
        width="19"
        height="19"
        rx="6"
        stroke={stroke}
        strokeWidth="1.8"
      />
      <path
        d="M8 6.5h3.1a5.5 5.5 0 0 1 0 11H8v-11z"
        stroke={stroke}
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
};

export default DeepSeekLogo;
