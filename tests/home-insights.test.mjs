import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { homeInsights } from '../dist/home-insights.js';

function card(overrides = {}) {
  return { id:'base1-2', name:'Blastoise', setId:'base1', setName:'Base Set', lang:'en', kind:'card',
    addedAt:'2026-11-14T09:00:00Z', quantity:1, price:null, ...overrides };
}

test('Home ranks holdings by total value, retains recent unvalued cards and groups Pokémon across languages', () => {
  const collection = [
    card({quantity:2,price:25}),
    card({lang:'it',quantity:3,price:20,addedAt:'2026-11-15T09:00:00Z'}),
    card({id:'SV2a-202',name:'カメックスex',setId:'SV2a',setName:'ポケモンカード151',lang:'ja',manualValuation:{amount:95}}),
    card({id:'cc-ko-pokemon-card-151-202',name:'거북왕 ex',pokemonName:'Blastoise ex',setId:'cc-ko-pokemon-card-151',setName:'Pokémon Card 151',lang:'ko',price:10}),
    card({id:'base1-33',name:'Kadabra',addedAt:'2026-11-16T12:00:00Z'}),
    card({kind:'sealed',id:'sealed-custom',name:'A booster',manualValuation:{amount:100}}),
  ];
  const result = homeInsights(collection);
  assert.deepEqual(result.top.map(row=>row.value),[100,95,60,50]);
  assert.equal(result.recent[0].card.name,'Kadabra');
  assert.equal(result.recent[0].value,null);
  assert.deepEqual(result.sets.rows.map(row=>[row.name,row.quantity,row.value]),[['Base Set',6,110],['Pokémon Card 151',2,95]]);
  assert.deepEqual(result.pokemon.rows.map(row=>[row.name,row.quantity,row.value]),[['Blastoise',7,205],['Kadabra',1,0]]);
  assert.equal(result.pokemon.rows[0].share,1);
});

test('Home falls back to copy counts when values are missing and counts a team card once', () => {
  const {pokemon,sets}=homeInsights([
    card({name:'Mega Blastoise ex',quantity:3}),
    card({name:'Blastoise & Piplup-GX',quantity:2}),
    card({name:'Professor’s Research'}),
  ]);
  assert.equal(pokemon.byValue,false);
  assert.deepEqual(pokemon.rows.map(row=>[row.name,row.quantity]),[['Blastoise',3],['Blastoise & Piplup',2],['Other cards',1]]);
  assert.equal(pokemon.rows[0].share,.5);
  assert.equal(sets.rows[0].quantity,6);
});

test('the snapshot lists released expansions with three ranked, distinct product IDs each', async () => {
  const snapshot=JSON.parse(await readFile(new URL('../dist/top-pulls.json',import.meta.url),'utf8'));
  assert.equal(snapshot.sets.length,3);
  assert.ok(snapshot.sets.every(set=>set.releaseDate<=snapshot.marketDate.slice(0,10)));
  assert.deepEqual(snapshot.sets.map(set=>set.releaseDate),snapshot.sets.map(set=>set.releaseDate).sort().reverse());
  for(const set of snapshot.sets){
    assert.equal(set.cards.length,3);
    assert.equal(new Set(set.cards.map(card=>card.productId)).size,3);
    assert.ok(set.cards.every(card=>card.price>0&&typeof card.id==='string'));
    assert.deepEqual(set.cards.map(card=>card.price),set.cards.map(card=>card.price).sort((a,b)=>b-a));
  }
  const delta=snapshot.sets.find(set=>set.id==='me06');
  if(delta){
    const card=delta.cards.find(card=>card.id==='me06-138');
    if(card)assert.equal(card.productId,918982);
  }
});
