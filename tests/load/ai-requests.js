// Request bodies for tests/load/ai.jmx (slide 5): the 46 text requests of Kavan's AI
// benchmark (services/ai-service/bench/requests.json), one JSON body per line.
// The 4 form-only requests are left out: they never reach a model, so they would only
// make every configuration look faster.
//   node tests/load/ai-requests.js        -> tests/load/results/ai-requests.tsv
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', '..', 'services', 'ai-service', 'bench', 'requests.json');
const out = path.join(__dirname, 'results', 'ai-requests.tsv');
const { requests } = JSON.parse(fs.readFileSync(src, 'utf8'));
const lines = requests.filter((r) => r.request_text).map((r) => JSON.stringify({ request_text: r.request_text }));
fs.writeFileSync(out, `${lines.join('\n')}\n`);
console.log(`${lines.length} request bodies -> ${path.relative(process.cwd(), out)}`);
