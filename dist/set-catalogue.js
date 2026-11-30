import { getSet, getSets } from './catalog.js';
import { marketLanguage } from './languages.js';
import { getRegionalSets, hasRegionalCatalogue, isRegionalIdentity } from './regional-catalogue.js';

const ROOT='/api/set-catalogue/';
const normalize=value=>String(value??'').normalize('NFKD').replace(/\p{M}/gu,'').trim().toLowerCase();
export const setRegion=lang=>marketLanguage(lang)==='en'?'tcg':'ocg';
const snapshots=new Map(),pending=new Map();

export function setArtworkURL(value,kind) {
  if(typeof value!=='string')return '';
  if(/^[a-f0-9]{32}$/.test(value))return `https://img.cardcorpus.com/s1/480/${value}.avif`;
  if(/^https:\/\/img\.cardcorpus\.com\/s1\/480\/[a-f0-9]{32}\.avif$/.test(value))return value;
  const match=value.match(/^(https:\/\/assets\.tcgdex\.net\/(?:[\w.-]+\/)+(logo|symbol))(?:\.(webp|png|jpg))?$/);
  return match&&match[2]===kind?`${match[1]}.${match[3]||'webp'}`:'';
}

export async function setCatalogueDocument(path) {
  const saved=snapshots.get(path);
  if(saved&&saved.until>Date.now())return saved.data;
  if(pending.has(path))return pending.get(path);
  const request=Promise.resolve().then(async()=>{
    try {
      const response=await fetch(`${ROOT}${path}`,{credentials:'omit',signal:AbortSignal.timeout?.(8000)});
      if(response.ok){
        const data=await response.json();
        snapshots.delete(path);
        snapshots.set(path,{data,until:Date.now()+300_000});
        if(snapshots.size>40)snapshots.delete(snapshots.keys().next().value);
        return data;
      }
    } catch {}
    return saved?.data??null;
  }).finally(()=>pending.delete(path));
  pending.set(path,request);
  return request;
}

export function mergeSetDirectories(provider,regional) {
  const codes=new Map();
  for(const set of regional){
    const code=normalize(set.code).split(' ')[0];
    if(code)codes.set(code,codes.has(code)?null:set);
  }
  const providerIds=new Set(provider.map(set=>normalize(set.id)));
  return [...provider.map(set=>{
    const alternative=codes.get(normalize(set.id));
    return alternative?{...alternative,...set,releaseDate:set.releaseDate||alternative.releaseDate,
      logo:set.logo||alternative.logo,symbol:set.symbol||alternative.symbol,
      total:Math.max(set.total||0,alternative.total||0),fallbackId:alternative.id}:set;
  }),...regional.filter(set=>{
    const code=normalize(set.code).split(' ')[0];
    return codes.get(code)!==set||!providerIds.has(code);
  })];
}

export async function loadSetDirectory(lang) {
  const saved=await setCatalogueDocument(`index/${lang}`);
  if(Array.isArray(saved?.sets)&&saved.sets.length)return saved;
  const [provider,regional]=await Promise.allSettled([getSets(lang),hasRegionalCatalogue(lang)?getRegionalSets(lang):[]]);
  const sets=mergeSetDirectories(provider.status==='fulfilled'?provider.value
    .filter(set=>set?.id&&set.name&&!/^(?:[AB]\d|P-[AB]$)/.test(set.id))
    .map(set=>({...set,total:set.cardCount?.total})).reverse():[],regional.status==='fulfilled'?regional.value:[]);
  if(!sets.length&&provider.status==='rejected')throw provider.reason;
  return {sets};
}

async function regionalSet(id,lang) {
  const saved=await setCatalogueDocument(`regional/${lang}/${id}`);
  return Array.isArray(saved?.cards)&&saved.cards.length?saved:getSet(id,lang);
}

async function providerSet(id,lang) {
  const saved=await setCatalogueDocument(`checklist/${lang}/${id}`);
  return Array.isArray(saved?.cards)&&saved.id===id?saved:getSet(id,lang);
}

function verifiedReference(market,id) {
  const marketDate=Number.isFinite(Date.parse(market?.marketDate))?market.marketDate:'';
  const key=id.toLowerCase();
  const quote=marketDate&&Object.hasOwn(market.prices||{},key)?market.prices[key]:null;
  return Number.isFinite(quote?.amount)&&quote.amount>0&&Number.isSafeInteger(quote.productId)&&quote.productId>0
    ? {...quote,marketDate}:null;
}

export async function loadSetReference(setId,id) {
  return verifiedReference(await setCatalogueDocument(`prices/${setId.toLowerCase()}`),id);
}

export async function loadFullSet(id,lang,entry) {
  const regional=isRegionalIdentity(id,lang);
  const priceTask=setRegion(lang)==='tcg'?setCatalogueDocument(`prices/${id.toLowerCase()}`):null;
  let cards;
  try {cards=await (regional?regionalSet(id,lang):providerSet(id,lang));}
  catch(error){if(!entry?.fallbackId)throw error;}
  if(!cards?.cards.length&&entry?.fallbackId)cards=await regionalSet(entry.fallbackId,lang);
  const market=await priceTask;
  const marketDate=Number.isFinite(Date.parse(market?.marketDate))?market.marketDate:'';
  return {...entry,...cards,logo:entry?.logo||cards.logo,symbol:entry?.symbol||cards.symbol,
    displayCode:entry?.code||cards?.abbreviation?.official||id,marketDate,
    cards:cards.cards.map(card=>{
      return {...card,lang,setId:card.setId||cards.id,setName:card.setName||cards.name,setTotal:card.setTotal||cards.cardCount?.total||cards.cards.length,
        rarity:card.rarity||market?.rarities?.[card.id.toLowerCase()]||'',
        reference:verifiedReference(market,card.id)};
    })};
}

export function filterSetDirectory(sets,query,order) {
  const term=normalize(query);
  const matches=sets.filter(set=>normalize(`${set.name} ${set.englishName??''} ${set.id} ${set.code??''}`).includes(term));
  if(order==='name')return matches.sort((a,b)=>a.name.localeCompare(b.name));
  return matches.sort((a,b)=>(b.releaseDate??'').localeCompare(a.releaseDate??''));
}

export function filterSetCards(cards,query,order) {
  const term=normalize(query);
  const matches=cards.filter(card=>normalize(`${card.name} ${card.pokemonName??''} ${card.localId} ${card.rarity}`).includes(term));
  if(order==='price')matches.sort((a,b)=>(b.reference?.amount??-1)-(a.reference?.amount??-1));
  return matches;
}
