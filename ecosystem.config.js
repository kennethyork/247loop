// pm2 config for running 247loop on a VPS.
//   Start:   pm2 start ecosystem.config.js
//   Save:    pm2 save
// The setup code for your first login is printed in: pm2 logs 247loop
module.exports = {
  apps: [{
    name: '247loop',
    script: 'server.js',
    cwd: __dirname,
    autorestart: true,
    max_restarts: 50,
    restart_delay: 5000,
    env: {
      HOST: '127.0.0.1', // only reachable through CloudPanel/nginx, not directly
      PORT: '8080',
    },
  }],
};
