const fs = require('node:fs');
const path = require('node:path');
const set = require('@iconify-json/solar/icons.json');
const root = path.resolve(__dirname, '../src');
const selected = new Set(['question-circle-linear']);
function walk(folder) {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const filename = path.join(folder, entry.name);
    if (entry.isDirectory()) walk(filename);
    else if (/\.[tj]sx?$/.test(entry.name)) {
      for (const match of fs.readFileSync(filename, 'utf8').matchAll(/['"]([a-z0-9-]+)['"]/g)) {
        if (set.icons[match[1]]) selected.add(match[1]);
      }
    }
  }
}
walk(root);
fs.writeFileSync(path.join(root, 'ui/solar-icons.json'), JSON.stringify({ width: set.width, height: set.height, icons: Object.fromEntries([...selected].sort().map(name => [name, set.icons[name]])) }) + '\n');
console.log(`Bundled ${selected.size} Solar icons instead of ${Object.keys(set.icons).length}.`);
