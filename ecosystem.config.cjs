module.exports = {
  apps: [{
    name: 'charon',
    script: 'index.js',
    cwd: __dirname,
    max_restarts: 50,
    restart_delay: 5000,
    max_memory_restart: '500M',
    env: {
      NODE_ENV: 'production',
    },
    error_file: './charon.err',
    out_file: './charon.out',
    log_file: './charon.log',
    merge_logs: true,
    time: true,
  }],
};
