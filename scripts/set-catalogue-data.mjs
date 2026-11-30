import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CATALOGUE_LANGUAGES } from '../dist/languages.js';
import { mergeSetDirectories, setArtworkURL } from '../dist/set-catalogue.js';

export const REGIONAL_CATALOGUES = Object.freeze({ko:'korean','zh-cn':'zh-hans','zh-tw':'zh-hant',th:'thai',id:'indonesian'});
const ARTWORK_CATALOGUES = Object.freeze({en:'english',it:'italian',es:'spanish',fr:'french',de:'german',
  pt:'portuguese',nl:'dutch',pl:'polish',ru:'russian',ja:'japanese',...REGIONAL_CATALOGUES});
export const SET_CATALOGUE_METADATA=Object.freeze({artworkVersion:1});
const physicalId=/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,99}$/;
const ISO_DAY=/^\d{4}-\d{2}-\d{2}$/;
const excludedSeries=new Set(['Pokémon TCG Pocket']);
const supplementalSeries=new Set(['Miscellaneous','Trainer kits',"McDonald's Collection",'POP']);
const alternateArtwork=new Map([
  ['30th-G','ed07baa9cd3886786d67b78c16175a95'],
  ['30th-R','0c6698c7000230d6ee60dfd7505af409'],
  ['30th-B','1bc35d31c4fbe03f0a15654b269eee9c'],
]); // CardCorpus English snapshot ee2eb604dd80b33eddbdb7a300022e2f3d6e36f8, CC BY 4.0.

async function prepareChecklists(directories,docs,download){
  const queue=[...directories].flatMap(([lang,sets])=>sets.filter(set=>!set.id.startsWith('cc-')).map(set=>({lang,set})));
  let cursor=0;
  await Promise.all(Array.from({length:5},async()=>{
    while(cursor<queue.length){
      const {lang,set}=queue[cursor++];
      const result=await download(`${lang}/sets/${encodeURIComponent(set.id)}`,{optional:true});
      if(result===null)continue;
      if(result.id!==set.id||!Array.isArray(result.cards))throw new Error(`Unexpected checklist for ${lang}/${set.id}.`);
      const cards=result.cards.filter(card=>physicalSetId(card.id)&&typeof card.name==='string')
        .map(({id,name,localId,image})=>({id,name,localId:String(localId??''),image}));
      if(new Set(cards.map(card=>card.id)).size!==cards.length)throw new Error(`Duplicate card in ${lang}/${set.id}.`);
      if(cards.length)set.total=cards.length;
      set.logo||=setArtworkURL(result.logo,'logo');
      set.symbol||=setArtworkURL(result.symbol,'symbol');
      docs.set(`checklist/${lang}/${set.id}`,{...set,name:result.name?.trim()||set.name,
        releaseDate:result.releaseDate||set.releaseDate,cardCount:result.cardCount,cards});
    }
  }));
}

export function physicalSetId(value){
  return typeof value==='string'&&physicalId.test(value)&&!value.includes('..');
}

const normalizedSetText=value=>String(value??'').normalize('NFKC').trim().toLowerCase();
const printedCode=value=>normalizedSetText(value).split(/\s+/)[0];

function artworkForSet(set,code,candidates){
  const sameCode=candidates.filter(candidate=>printedCode(candidate.printedCode)===printedCode(code));
  const name=normalizedSetText(set.name);
  const sameName=(sameCode.length?sameCode:candidates)
    .filter(candidate=>[candidate.name,candidate.englishName].some(value=>normalizedSetText(value)===name));
  const match=sameCode.length===1?sameCode[0]:sameName.length===1?sameName[0]:null;
  return {logo:setArtworkURL(match?.logo,'logo')||setArtworkURL(set.logo,'logo'),
    symbol:setArtworkURL(match?.symbol,'symbol')||setArtworkURL(set.symbol,'symbol')};
}

async function seriesSets(path, isWestern){
  const result=new Map();
  for(const series of await readdir(path,{withFileTypes:true})){
    if(!series.isDirectory()||excludedSeries.has(series.name))continue;
    const folder=join(path,series.name);
    for(const file of await readdir(folder,{withFileTypes:true})){
      if(!file.isFile()||!file.name.endsWith('.ts'))continue;
      const source=await readFile(join(folder,file.name),'utf8');
      const id=source.match(/^\s*id:\s*["']([\w.+-]+)["']/m)?.[1];
      if(!physicalSetId(id))continue;
      const name=file.name.slice(0,-3);
      result.set(id.toLowerCase(),{
        id,name,series:series.name,folder:join(folder,name),
        releaseDate:source.match(/^\s*releaseDate:\s*["'](\d{4}-\d{2}-\d{2})["']/m)?.[1]||'',
        code:source.match(/\babbreviations:\s*\{[^}]*\bofficial:\s*["']([^"']+)["']/s)?.[1]||id,
        category:/\bpromos?\b|\bprize pack\b|\benergy\b/i.test(name)||supplementalSeries.has(series.name)?'other':'expansion',
        marketId:Number(source.match(/^\s*cardmarket:\s*(\d+)/m)?.[1]),
        size:Number(source.match(/^\s*official:\s*([1-9]\d*)/m)?.[1]),
        western:isWestern,
      });
    }
  }
  return result;
}

export function buildRegionalDocuments(lang,source,day){
  const {sets,cards}=source;
  if(!Array.isArray(sets)||!Array.isArray(cards)||!sets.length||!cards.length)throw new Error(`Incomplete CardCorpus catalogue for ${lang}.`);
  const docs=new Map(), setBySourceId=new Map();
  for(const set of sets){
    const slug=set.id.split('/').at(-1),id=`cc-${lang}-${slug}`;
    const date=set.released?.date??'';
    if(!physicalSetId(id)||typeof set.name!=='string'||date>day&&ISO_DAY.test(date))continue;
    const entry={id,name:(set.englishName||set.name).trim(),nativeName:set.name.trim(),code:set.printedCode||'',releaseDate:date,total:0,
      logo:setArtworkURL(set.logo,'logo'),symbol:setArtworkURL(set.symbol,'symbol')};
    const detail={...entry,cards:[]};
    setBySourceId.set(set.id,detail);
  }
  for(const card of cards){
    const set=setBySourceId.get(card.set);
    if(!set)continue;
    const id=`${set.id}-${card.id}`, picture=card.picture?.front?.image;
    if(!physicalSetId(id)||typeof card.name!=='string')continue;
    set.cards.push({id,name:card.name,pokemonName:card.englishName||'',localId:String(card.number?.short??card.id),
      image:/^[a-f0-9]{32}$/.test(picture)?`https://img.cardcorpus.com/s1/480/${picture}.avif`:'',
      rarity:card.rarity||''});
  }
  const index=[];
  for(const set of setBySourceId.values()){
    if(!set.cards.length)continue;
    const {cards,...entry}=set;
    const unique=new Set(cards.map(card=>card.id));
    if(unique.size!==cards.length)throw new Error(`Duplicate card in ${entry.id}.`);
    const record={...entry,total:cards.length};
    index.push(record);
    docs.set(`regional/${lang}/${record.id}`,{...record,cards});
  }
  if(!index.length)throw new Error(`No released regional sets for ${lang}.`);
  return {index,docs};
}

export function rankTopPulls(sets,priceDocuments,setDetails,marketDate){
  const expansions=new Map();
  const sorted=sets.filter(set=>set.category==='expansion'&&set.releaseDate&&set.size>0)
    .sort((a,b)=>b.releaseDate.localeCompare(a.releaseDate)||b.size-a.size);
  for(const set of sorted){
    const key=set.marketId||set.id;
    if(!expansions.has(key))expansions.set(key,[]);
    expansions.get(key).push(set);
  }
  return {marketDate,sets:[...expansions.values()].slice(0,3).map(([main,...related])=>{
    const cards=[main,...related.filter(set=>set.releaseDate===main.releaseDate)].flatMap(set=>
      (setDetails.get(set.id)?.cards||[]).flatMap(card=>{
        const reference=priceDocuments.get(set.id.toLowerCase())?.prices[card.id.toLowerCase()];
        if(!reference)return [];
        const alternative=alternateArtwork.get(card.id);
        return [{id:card.id,name:card.name,localId:alternative?`${card.localId}/RGB`:card.localId,
          image:alternative?`https://img.cardcorpus.com/s1/480/${alternative}.avif`:card.image,setId:set.id,
          price:reference.amount,productId:reference.productId}];
      }));
    cards.sort((a,b)=>b.price-a.price||a.id.localeCompare(b.id));
    return {id:main.id,name:main.name,releaseDate:main.releaseDate,cards:cards.slice(0,3)};
  })};
}

export async function buildCatalogue({sourceRoot,download,loadRegional,loadSetArtwork=async()=>[],marketGuide,marketProducts,now=new Date()}){
  const marketTimestamp=Date.parse(marketGuide.createdAt);
  if(marketGuide.version!==1||marketProducts.version!==1||!Array.isArray(marketGuide.priceGuides)||!Array.isArray(marketProducts.products)
    ||!Number.isFinite(marketTimestamp)||marketTimestamp>now.getTime()+300_000||!marketGuide.priceGuides.length||!marketProducts.products.length){
    throw new Error('Unexpected Cardmarket payload.');
  }
  const marketDate=new Date(marketTimestamp).toISOString();
  const day=now.toISOString().slice(0,10), docs=new Map();
  const [western,asian]=await Promise.all([seriesSets(join(sourceRoot,'data'),true),seriesSets(join(sourceRoot,'data-asia'),false)]);
  const digital=new Set((await download('en/series/tcgp')).sets.map(set=>set.id.toLowerCase()));
  const directories=new Map();
  for(const {code} of CATALOGUE_LANGUAGES){
    const regionalSource=REGIONAL_CATALOGUES[code];
    const [provider,regional,artwork]=await Promise.all([
      download(`${code}/sets`),regionalSource?loadRegional(code,regionalSource):null,
      regionalSource?[]:loadSetArtwork(ARTWORK_CATALOGUES[code]),
    ]);
    if(!Array.isArray(provider))throw new Error(`Unexpected TCGdex set list for ${code}.`);
    const providerSets=provider.flatMap(set=>{
      if(!physicalSetId(set.id)||typeof set.name!=='string'||digital.has(set.id.toLowerCase()))return [];
      const reference=(asian.has(set.id.toLowerCase())&&['ja','ko','zh-tw','zh-cn','th','id'].includes(code)?asian:western).get(set.id.toLowerCase());
      if(reference?.releaseDate>day)return [];
      const editionCode=reference?.code||set.id;
      return [{id:set.id,name:set.name.trim(),code:editionCode,releaseDate:reference?.releaseDate||'',total:set.cardCount?.total??0,
        ...artworkForSet(set,editionCode,regional?.sets??artwork)}];
    }).reverse();
    const regionalDocuments=regional?buildRegionalDocuments(code,regional,day):{docs:[],index:[]};
    for(const [key,value] of regionalDocuments.docs)docs.set(key,value);
    const sets=mergeSetDirectories(providerSets,regionalDocuments.index);
    if(!sets.length)throw new Error(`Set directory ${code} is empty.`);
    directories.set(code,sets);
    docs.set(`index/${code}`,{sets});
  }

  const products=new Map(marketProducts.products.map(row=>[row.idProduct,row]));
  const prices=new Map(marketGuide.priceGuides.map(row=>[row.idProduct,row.trend]));
  const referenceOwners=new Map(), setFiles=new Map();
  for(const set of western.values()){
    if(!set.marketId||set.releaseDate>day)continue;
    const directory=await readdir(set.folder,{withFileTypes:true}).catch(error=>{
      if(error.code!=='ENOENT')throw error;
      return [];
    });
    const entries=[];
    for(const file of directory){
      if(!file.isFile()||!file.name.endsWith('.ts'))continue;
      const id=`${set.id}-${file.name.slice(0,-3)}`.toLowerCase();
      if(!physicalSetId(id))continue;
      const body=await readFile(join(set.folder,file.name),'utf8');
      const rarity=body.match(/^\s*rarity:\s*["']([^"']+)["']/m)?.[1]||'';
      const references=new Set([...body.matchAll(/^\s*cardmarket:\s*(\d+)/gm)].map(match=>Number(match[1])));
      const candidates=[...references].filter(productId=>{
        const product=products.get(productId);
        if(product?.idExpansion!==set.marketId||product.idCategory!==51)return false;
        const previous=referenceOwners.get(productId);
        referenceOwners.set(productId,previous===undefined||previous===id?id:false);
        return true;
      });
      entries.push({id,rarity,candidates});
    }
    setFiles.set(set.id.toLowerCase(),entries);
  }
  const priceDocuments=new Map();
  for(const [setId,entries] of setFiles){
    const quotes={},rarities={};
    for(const {id,rarity,candidates} of entries){
      if(rarity)rarities[id]=rarity;
      const valid=candidates.filter(candidate=>referenceOwners.get(candidate)===id);
      if(valid.length!==1)continue;
      const [productId]=valid, amount=prices.get(productId);
      if(Number.isFinite(amount)&&amount>0)quotes[id]={amount,productId};
    }
    priceDocuments.set(setId,{marketDate,prices:quotes,rarities});
    docs.set(`prices/${setId}`,priceDocuments.get(setId));
  }

  await prepareChecklists(directories,docs,download);
  const english=directories.get('en');
  const published=new Map(english.map(set=>[set.id.toLowerCase(),set]));
  const released=[...western.values()].filter(set=>published.has(set.id.toLowerCase())&&set.releaseDate&&set.releaseDate<=day)
    .map(set=>({...set,name:published.get(set.id.toLowerCase()).name}));
  const topCandidates=rankTopPulls(released,priceDocuments,new Map(),marketDate);
  if(topCandidates.sets.length!==3)throw new Error('Unable to identify the latest three Western expansions.');
  const selectedIds=new Set(topCandidates.sets.map(set=>set.id));
  const selectedMarketIds=new Set(released.filter(set=>selectedIds.has(set.id)&&set.marketId).map(set=>set.marketId));
  const topDetails=new Map();
  for(const set of released.filter(set=>selectedIds.has(set.id)||selectedMarketIds.has(set.marketId))){
    const detail=docs.get(`checklist/en/${set.id}`);
    if(detail)topDetails.set(set.id,detail);
  }
  docs.set('top-pulls',rankTopPulls(released,priceDocuments,topDetails,marketDate));
  docs.set('metadata',SET_CATALOGUE_METADATA);
  return {docs,marketDate,publishedAt:now.toISOString()};
}
