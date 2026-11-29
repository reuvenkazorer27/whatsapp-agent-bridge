// Send guard: every send goes through here. Any recipient not on the list is blocked before anything leaves the computer.
function makeGuardedSend(client, allowed) {
    return async function guardedSend(to, content, options = {}) {
        if (!allowed.has(to)) {
            const err = new Error(`BLOCKED: ${to} is not the allowed contact`);
            err.code = 'BLOCKED';
            throw err;
        }
        return client.sendMessage(to, content, options);
    };
}
module.exports = { makeGuardedSend };
