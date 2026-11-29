// Runs bot.js and restarts it automatically if it crashes or disconnects.
// Usage: node supervise.js   (instead of node bot.js)
const { spawn } = require('child_process');
const path = require('path');
let restarts = 0;
let lastStart = 0;
function start() {
    lastStart = Date.now();
    const child = spawn(process.execPath, [path.join(__dirname, 'bot.js')], { stdio: 'inherit', env: process.env });
    child.on('exit', (code) => {
        if (Date.now() - lastStart > 5 * 60 * 1000) restarts = 0; // ran stably: reset the backoff
        const wait = Math.min(60000, 3000 * 2 ** restarts++);
        console.log(`[supervisor] bot exited (code ${code}), restarting in ${wait / 1000}s`);
        setTimeout(start, wait);
    });
    const stop = () => { child.kill(); process.exit(0); };
    process.removeAllListeners('SIGINT');
    process.on('SIGINT', stop);
}
start();
