import { marketLanguage } from './languages.js';
import { effectivePrice } from './model.js';
import { catalogueSetName, collectionPokemon } from './pokemon-search.js';

const RECENT_LIMIT = 5;
const DISTRIBUTION_LIMIT = 5;

function setGroup(card) {
  const id = (card.setId || '').toLowerCase();
  const name = catalogueSetName(card.setName, card.setId, card.lang) || 'Unknown set';
  const region = marketLanguage(card.lang) === 'en' ? 'TCG' : 'OCG';
  const regionalPrefix = `cc-${card.lang}-`;
  const regionalId = id.startsWith(regionalPrefix) ? id.slice(regionalPrefix.length) : id;
  const identity = region === 'OCG' && ['sv2a','pokemon-card-151'].includes(regionalId) ? 'sv2a' : regionalId;
  return { key:`${region}:${identity || name.toLowerCase()}`, name, region };
}

function addGroup(groups, group, {card,value}) {
  if (!groups.has(group.key)) groups.set(group.key,{...group,quantity:0,valuedQuantity:0,value:0});
  const total = groups.get(group.key);
  total.quantity += card.quantity;
  if (value !== null) {
    total.valuedQuantity += card.quantity;
    total.value += value;
  }
}

function distribution(groups) {
  const rows = [...groups.values()];
  const labels = new Map();
  for (const {name} of rows) labels.set(name,(labels.get(name)||0)+1);
  const byValue = rows.some(row=>row.value>0);
  rows.sort((a,b)=>(byValue?b.value-a.value:0)||b.quantity-a.quantity||a.name.localeCompare(b.name));
  const total = rows.reduce((sum,row)=>sum+(byValue?row.value:row.quantity),0);
  return { byValue, rows:rows.map(row=>({
    ...row, label:labels.get(row.name)>1&&row.region?`${row.name} · ${row.region}`:row.name,
    share:total?(byValue?row.value:row.quantity)/total:0,
  })), visible:DISTRIBUTION_LIMIT };
}

export function homeInsights(collection) {
  const sets = new Map(), pokemon = new Map();
  const entries = collection.map(card=>{
    const unit = effectivePrice(card);
    return { card, value:unit===null?null:unit*card.quantity };
  });
  for (const entry of entries) {
    if (entry.card.kind==='sealed') continue;
    const species = collectionPokemon(entry.card) || 'Other cards';
    addGroup(sets,setGroup(entry.card),entry);
    addGroup(pokemon,{key:species,name:species},entry);
  }
  return {
    top:entries.filter(entry=>entry.value!==null).sort((a,b)=>b.value-a.value||b.card.addedAt.localeCompare(a.card.addedAt)).slice(0,RECENT_LIMIT),
    recent:entries.sort((a,b)=>b.card.addedAt.localeCompare(a.card.addedAt)).slice(0,RECENT_LIMIT),
    sets:distribution(sets), pokemon:distribution(pokemon),
  };
}
