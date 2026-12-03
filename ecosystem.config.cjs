module.exports = {
  apps: [
    {
      name: "whale-copy-sim",
      script: "npx",
      args: "tsx src/index.ts",
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      max_memory_restart: "1G",
      kill_timeout: 15000,
      env: {
        NODE_ENV: "production"
      }
    }
  ]
};
