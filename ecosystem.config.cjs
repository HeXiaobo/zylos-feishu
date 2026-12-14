const path = require('path');
const os = require('os');
const zylosDir = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');

module.exports = {
  apps: [{
    name: 'zylos-feishu',
    script: 'src/index.js',
    cwd: path.join(zylosDir, '.claude/skills/feishu'),
    env: {
      NODE_ENV: 'production'
    },
    autorestart: true,
    max_restarts: 10,
    restart_delay: 5000,
    error_file: path.join(zylosDir, 'components/feishu/logs/error.log'),
    out_file: path.join(zylosDir, 'components/feishu/logs/out.log'),
    log_date_format: 'YYYY-MM-DD HH:mm:ss'
  }]
};
