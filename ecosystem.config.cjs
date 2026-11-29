// pm2 start ecosystem.config.cjs
module.exports = {
    apps: [{
        name: 'futebot',
        script: 'src/index.js',
        autorestart: true,
        max_memory_restart: '1G',
        restart_delay: 5000,
        max_restarts: 10,
        min_uptime: '10s',
        kill_timeout: 5000,
        error_file: './logs/err.log',
        out_file: './logs/out.log',
        time: true,
    }],
};
