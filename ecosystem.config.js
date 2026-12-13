module.exports = {
  apps: [{
    name: 'spill-id',
    script: 'server.js',
    node_args: '--env-file=.env',
    max_memory_restart: '200M',
    autorestart: true,
  }],
};
