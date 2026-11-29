// Small test MCP server (stdio, JSON-RPC), no dependencies.
// Holds the stock of a fictional shop, so the model cannot know the answers without calling the tools.
// Tools: list_items (read-only), get_stock (read-only), reserve_item (changes state, in memory only).
import readline from 'readline';
import fs from 'fs';

const LOG = process.env.MCP_LOG; // if set: every tool call is logged here
const stock = {
    'olive oil': { qty: 17, shelf: 'B3', price: 42.9 },
    'sourdough bread': { qty: 4, shelf: 'A1', price: 18.5 },
    'goat cheese': { qty: 0, shelf: 'C2', price: 31 },
    'za\'atar': { qty: 52, shelf: 'D4', price: 12 },
};
const reservations = [];

const TOOLS = [
    {
        name: 'list_items',
        description: 'List all items in the store inventory.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
    },
    {
        name: 'get_stock',
        description: 'Get the quantity in stock, shelf location and price (ILS) of one item.',
        inputSchema: { type: 'object', properties: { item: { type: 'string', description: 'item name, e.g. "olive oil"' } }, required: ['item'] },
        annotations: { readOnlyHint: true },
    },
    {
        name: 'reserve_item',
        description: 'Reserve a quantity of an item for a customer. Returns a reservation code.',
        inputSchema: { type: 'object', properties: { item: { type: 'string' }, qty: { type: 'integer' }, customer: { type: 'string' } }, required: ['item', 'qty', 'customer'] },
        annotations: { readOnlyHint: false },
    },
];

function call(name, args = {}) {
    if (LOG) fs.appendFileSync(LOG, JSON.stringify({ time: new Date().toISOString(), tool: name, args }) + '\n');
    const key = String(args.item || '').toLowerCase().trim();
    if (name === 'list_items') return Object.keys(stock).join(', ');
    if (name === 'get_stock') {
        const s = stock[key];
        if (!s) throw new Error(`unknown item "${args.item}". Known items: ${Object.keys(stock).join(', ')}`);
        return `${key}: ${s.qty} in stock, shelf ${s.shelf}, price ${s.price} ILS`;
    }
    if (name === 'reserve_item') {
        const s = stock[key];
        if (!s) throw new Error(`unknown item "${args.item}"`);
        if (args.qty > s.qty) throw new Error(`only ${s.qty} left`);
        s.qty -= args.qty;
        const code = 'R-' + (1000 + reservations.length * 7 + args.qty);
        reservations.push({ code, ...args });
        return `reserved ${args.qty} x ${key} for ${args.customer}. Code ${code}. ${s.qty} left.`;
    }
    throw new Error(`unknown tool ${name}`);
}

const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    const { id, method, params } = req;
    if (id === undefined) return; // notifications (e.g. notifications/initialized)
    try {
        if (method === 'initialize')
            return out({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'inventory', version: '1.0.0' } } });
        if (method === 'tools/list') return out({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        if (method === 'tools/call') {
            try {
                return out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: call(params.name, params.arguments) }] } });
            } catch (e) {
                return out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: e.message }], isError: true } });
            }
        }
        if (method === 'ping') return out({ jsonrpc: '2.0', id, result: {} });
        out({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    } catch (e) {
        out({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
    }
});
