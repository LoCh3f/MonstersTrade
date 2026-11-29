import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [dataPath, revision] = process.argv.slice(2);
if (!dataPath || !/^[a-f0-9]{40}$/.test(revision ?? '')) {
  throw new Error('Pass the TCGdex cards-database data directory and its full Git revision.');
}

const cardmarket = 'https://downloads.s3.cardmarket.com/productCatalog';
const tcgdex = 'https://api.tcgdex.net/v2/en';
const today = new Date().toISOString().slice(0,10);
const excludedSeries = new Set(['Pokémon TCG Pocket','Miscellaneous','Trainer kits',"McDonald's Collection",'POP']);
// CardCorpus English 30th Celebration, CC BY 4.0, snapshot ee2eb604dd80b33eddbdb7a300022e2f3d6e36f8.
// TCGdex lists these prints but their artwork paths return 404.
const alternateArtwork = new Map([
  ['30th-G','ed07baa9cd3886786d67b78c16175a95'],
  ['30th-R','0c6698c7000230d6ee60dfd7505af409'],
  ['30th-B','1bc35d31c4fbe03f0a15654b269eee9c'],
]);
const sets = [];

for (const series of await readdir(dataPath,{withFileTypes:true})) {
  if (!series.isDirectory() || excludedSeries.has(series.name)) continue;
  const directory = join(dataPath,series.name);
  for (const file of await readdir(directory)) {
    if (!file.endsWith('.ts') || /\bpromos?\b|\bprize pack\b|\benergy\b/i.test(file)) continue;
    const source = await readFile(join(directory,file),'utf8');
    const id = source.match(/^\s*id:\s*["']([\w.+-]+)["']/m)?.[1];
    const releaseDate = source.match(/^\s*releaseDate:\s*["'](\d{4}-\d{2}-\d{2})["']/m)?.[1];
    const size = Number(source.match(/^\s*official:\s*([1-9]\d*)/m)?.[1]);
    const marketId = Number(source.match(/^\s*cardmarket:\s*(\d+)/m)?.[1]);
    if (id && releaseDate && releaseDate<=today && marketId && size) {
      sets.push({id,releaseDate,marketId,size,directory:join(directory,file.slice(0,-3))});
    }
  }
}

const expansions = new Map();
for (const set of sets.sort((a,b)=>b.releaseDate.localeCompare(a.releaseDate)||b.size-a.size)) {
  if (!expansions.has(set.marketId)) expansions.set(set.marketId,[]);
  expansions.get(set.marketId).push(set);
}
const latest = [...expansions.values()].slice(0,3);
if (latest.length!==3) throw new Error('The catalogue did not contain three released physical expansions.');

async function download(url) {
  const response = await fetch(url,{signal:AbortSignal.timeout(25_000),redirect:'error'});
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.json();
}

const [catalogue,guide] = await Promise.all([
  download(`${cardmarket}/productList/products_singles_6.json`),
  download(`${cardmarket}/priceGuide/price_guide_6.json`),
]);
if (catalogue.version!==1 || guide.version!==1 || !Number.isFinite(Date.parse(guide.createdAt))) {
  throw new Error('Unexpected Cardmarket product catalogue or price guide.');
}

const products = new Map(catalogue.products.map(row=>[row.idProduct,row]));
const prices = new Map(guide.priceGuides.map(row=>[row.idProduct,row.trend]));
const groups = await Promise.all(latest.map(async ([main,...subsets])=>{
  const candidates = [];
  const productCards = new Map();
  const included = [main,...subsets.filter(set=>set.releaseDate===main.releaseDate)];
  const metadata = await Promise.all(included.map(set=>download(`${tcgdex}/sets/${encodeURIComponent(set.id)}`)));
  for (const [index,set] of included.entries()) {
    const cards = metadata[index].cards;
    if (!Array.isArray(cards) || metadata[index].id!==set.id) throw new Error(`Unexpected catalogue details for ${set.id}`);
    for (const card of cards) {
      if (!/^[a-z0-9.+-]+$/i.test(card.localId) || card.id!==`${set.id}-${card.localId}`) continue;
      const file = await readFile(join(set.directory,`${card.localId}.ts`),'utf8').catch(error=>{
        if (error.code!=='ENOENT') throw error;
        return '';
      });
      const explicitProducts = new Set([...file.matchAll(/^\s*cardmarket:\s*(\d+)/gm)].map(match=>Number(match[1])));
      for (const productId of explicitProducts) {
        const product = products.get(productId);
        const price = prices.get(productId);
        if (product?.idExpansion!==set.marketId || product.idCategory!==51 || !Number.isFinite(price) || price<=0) continue;
        const previous = productCards.get(productId);
        productCards.set(productId,previous===undefined||previous===card.id?card.id:false);
        candidates.push({...card,setId:set.id,price,productId});
      }
    }
  }
  const seen = new Set();
  const cards = candidates.sort((a,b)=>b.price-a.price||a.id.localeCompare(b.id)).filter(card=>{
    if (productCards.get(card.productId)!==card.id || seen.has(card.id)) return false;
    seen.add(card.id);
    return true;
  }).slice(0,3).map(card=>{
    const image=alternateArtwork.get(card.id);
    return image?{...card,localId:`${card.localId}/RGB`,image:`https://img.cardcorpus.com/s1/480/${image}.avif`}:card;
  });
  if (cards.length!==3) throw new Error(`Only ${cards.length} ranked cards could be verified for ${main.id}.`);
  return { id:main.id, name:metadata[0].name, releaseDate:main.releaseDate, cards };
}));

const output = new URL('../dist/top-pulls.json',import.meta.url);
const temporary = new URL(`../dist/.top-pulls-${process.pid}.tmp`,import.meta.url);
await writeFile(temporary,`${JSON.stringify({ catalogueRevision:revision, marketDate:new Date(guide.createdAt).toISOString(), sets:groups },null,2)}\n`);
await rename(temporary,output);
console.log(groups.map(set=>`${set.name}: ${set.cards.map(card=>`${card.id} (€${card.price})`).join(', ')}`).join('\n'));
