import { positions } from '../tools/positionsStore.mjs';

const opens = await positions.listOpen();
console.log(`Open positions (${opens.length})`);
for (const p of opens) {
  console.log(`- ${p.mint}  qty=${p.qty}  avg≈${p.avgPriceSol} SOL  first=${p.firstAt}`);
}
console.log('\nFiles:', positions.paths);
