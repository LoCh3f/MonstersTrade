import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { buildCatalogue } from '../scripts/set-catalogue-data.mjs';
import { createPublication, fetchProvider } from '../scripts/sync-set-catalogue.mjs';
import { handleSetCatalogue } from '../worker/set-catalogue.js';
import { filterSetCards, filterSetDirectory, loadFullSet, setArtworkURL } from '../dist/set-catalogue.js';

const latest='2026-11-29T08:00:00.000Z';
const prior='2026-11-28T08:00:00.000Z';

test('provider retries outlast a brief outage and leave missing optional checklists alone',async()=>{
  const url='https://catalogue.example/it/sets/newest';
  const delays=[];
  let attempts=0;
  const delay=async milliseconds=>{delays.push(milliseconds);};
  const request=async()=>++attempts<4?new Response(null,{status:503}):Response.json({id:'newest'});
  assert.deepEqual(await fetchProvider(url,{optional:true},{request,delay}),{id:'newest'});
  assert.equal(attempts,4);
  assert.deepEqual(delays,[2_000,5_000,12_000]);
  const missing=async()=>new Response(null,{status:404});
  assert.equal(await fetchProvider(url,{optional:true},{request:missing,delay:()=>assert.fail('Unexpected retry')}),null);
});

test('the next released expansion appears in the catalogue and Top pulls without an ID list',async t=>{
  const root=await mkdtemp(join(tmpdir(),'monstertrade-set-fixture-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=join(root,'data','Sample series');
  await mkdir(join(root,'data-asia'),{recursive:true});
  const sets=[
    ['set01','First release','2026-10-01'],['set02','Second release','2026-10-20'],
    ['set03','Third release','2026-11-10'],['newest','Incoming release','2026-11-29'],
  ];
  const products=[],priceGuides=[];
  for(const [index,[id,name,date]] of sets.entries()){
    await mkdir(join(dir,name),{recursive:true});
    await writeFile(join(dir,`${name}.ts`),`id: "${id}",\nreleaseDate: "${date}",\nofficial: 36,\ncardmarket: ${index+800},\n`);
    await writeFile(join(dir,name,'001.ts'),`rarity: "Illustration rare",\ncardmarket: ${1000+index},\n`);
    products.push({idProduct:1000+index,idExpansion:800+index,idCategory:51});
    if(id!=='newest')priceGuides.push({idProduct:1000+index,trend:10+index});
  }
  const options={
    sourceRoot:root,
    download:async path=>{
      if(path==='en/series/tcgp')return {sets:[{id:'A1'}]};
      if(path.endsWith('/sets'))return [...sets.map(([id,name])=>({id,name:`${name} `,cardCount:{total:1}})),{id:'A1',name:'Digital set'}];
      const id=path.split('/').at(-1);
      return {id,name:sets.find(set=>set[0]===id)[1],cards:[{id:`${id}-001`,name:'Pikachu',localId:'001'}]};
    },
    loadRegional:async(_lang,source)=>({sets:[{id:`${source}/regional-checklist`,name:'Regional set',released:{date:'2026-01'}}],
      cards:[{set:`${source}/regional-checklist`,id:'1',name:'Pikachu'}]}),
    loadSetArtwork:async category=>[
      {name:'Another expansion',printedCode:'newest EN',logo:'a'.repeat(32)},
      {name:'Incoming release',printedCode:'newest EN',logo:category==='italian'?'b'.repeat(32):'c'.repeat(32)},
    ],
    marketProducts:{version:1,products},marketGuide:{version:1,createdAt:prior,priceGuides},
  };
  const old=(await buildCatalogue({...options,now:new Date(prior)})).docs;
  assert.ok(old.get('index/en').sets.every(set=>set.id!=='newest'));
  const updated=(await buildCatalogue({...options,now:new Date(latest)})).docs;
  assert.deepEqual(updated.get('top-pulls').sets.map(set=>set.id),['newest','set03','set02']);
  assert.deepEqual(updated.get('top-pulls').sets[0].cards,[]);
  assert.equal(updated.get('checklist/en/newest').cards[0].id,'newest-001');
  const italianSet=updated.get('index/it').sets.find(set=>set.id==='newest');
  assert.equal(italianSet.name,'Incoming release');
  assert.equal(italianSet.logo,`https://img.cardcorpus.com/s1/480/${'b'.repeat(32)}.avif`);
  assert.equal(updated.get('checklist/it/newest').logo,italianSet.logo);
  assert.equal(updated.get('metadata').artworkVersion,1);
  assert.equal(updated.get('prices/set03').prices['set03-001'].productId,1002);
  assert.deepEqual(updated.get('prices/newest').prices,{});
  assert.equal(updated.get('regional/ko/cc-ko-regional-checklist').cards[0].id,'cc-ko-regional-checklist-1');
});

test('set artwork URLs accept only supported assets and complete extensionless TCGdex URLs',()=>{
  assert.equal(setArtworkURL('https://assets.tcgdex.net/en/base/base1/logo','logo'),
    'https://assets.tcgdex.net/en/base/base1/logo.webp');
  assert.equal(setArtworkURL('https://assets.tcgdex.net/en/base/base1/logo','symbol'),'');
  assert.equal(setArtworkURL('https://assets.tcgdex.net.example.org/logo.webp','logo'),'');
});

test('the Worker serves only a complete, current catalogue and a failed generation leaves it readable',async t=>{
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  sqlite.exec(await readFile(new URL('../migrations/0007_set_catalogue.sql',import.meta.url),'utf8'));
  const env={PRICES_DB:{prepare(sql){const values=[];return {
    bind(...args){values.push(...args);return this;},first(){return sqlite.prepare(sql).get(...values);},
  };}}};
  const read=path=>handleSetCatalogue(new Request(`https://monstertrade.example/api/set-catalogue/${path}`),env);
  const sample=(publishedAt,marketDate,name)=>createPublication({publishedAt,marketDate,docs:new Map([
    ['index/en',{sets:[{name}]}],['index/ja',{sets:[]}],['top-pulls',{sets:[]}],
    ['checklist/en/set01',{cards:[{name:"Farfetch'd "+'é'.repeat(60_000)}]}],
  ])});
  const old=sample(prior,prior,'First set');
  sqlite.exec(old.rows.join('\n'));
  sqlite.exec(old.activate);
  const next=sample(latest,latest,'New set');
  sqlite.exec(next.rows.slice(0,-1).join('\n'));
  sqlite.exec(next.activate);
  assert.equal((await (await read('index/en')).json()).sets[0].name,'First set');
  sqlite.exec(next.rows.join('\n'));
  sqlite.exec(next.activate);
  sqlite.exec(next.rows.join('\n'));
  assert.equal((await (await read('index/en')).json()).sets[0].name,'New set');
  assert.equal((await (await read('checklist/en/set01')).json()).cards[0].name.length,60_011);
  assert.equal((await (await read('status')).json()).generation,next.generation);
  const stale=sample('2026-11-30T08:00:00Z',prior,'Old prices');
  sqlite.exec(stale.rows.join('\n'));
  sqlite.exec(stale.activate);
  assert.equal((await (await read('status')).json()).generation,next.generation);
  for(const invalid of ['index/en/extra','index/unknown','prices/a..b','index/en?extra=1'])assert.equal((await read(invalid)).status,400);
});

test('published set detail and price are joined by exact printing, including unavailable and Korean fallback',async t=>{
  const requestPaths=[];
  t.mock.method(globalThis,'fetch',async url=>{
    requestPaths.push(url);
    const docs={
      '/api/set-catalogue/checklist/en/synthetic':{id:'synthetic',name:'Synthetic',cards:[
        {id:'synthetic-001',localId:'001',name:'Mega Rayquaza ex'},{id:'synthetic-138',localId:'138',name:'Mega Rayquaza ex'},
      ]},
      '/api/set-catalogue/prices/synthetic':{marketDate:latest,prices:{'synthetic-138':{amount:247.52,productId:918982}}},
      '/api/set-catalogue/checklist/ko/SV2a':{id:'SV2a',name:'151',cards:[]},
      '/api/set-catalogue/regional/ko/cc-ko-pokemon-card-151':{id:'cc-ko-pokemon-card-151',name:'Pokémon Card 151',cards:[
        {id:'cc-ko-pokemon-card-151-202',name:'거북왕 ex',localId:'202',rarity:'Special Art Rare'},
      ]},
    };
    assert.ok(Object.hasOwn(docs,url));
    return Response.json(docs[url]);
  });
  const set=await loadFullSet('synthetic','en');
  assert.equal(set.cards.length,2);
  assert.equal(set.cards[0].reference,null);
  assert.equal(set.cards[1].reference.amount,247.52);
  assert.equal(filterSetCards(set.cards,'Rayquaza','price')[0].localId,'138');
  const asian=await loadFullSet('SV2a','ko',{fallbackId:'cc-ko-pokemon-card-151'});
  assert.equal(asian.cards[0].id,'cc-ko-pokemon-card-151-202');
  assert.equal(asian.cards[0].reference,null);
  assert.equal(requestPaths.length,4);
  assert.equal(filterSetDirectory([{id:'sv2a',name:'Pokémon Card 151'}],'pokemon','release').length,1);
});
