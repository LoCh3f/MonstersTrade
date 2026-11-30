import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { experimental_readRawConfig } from 'wrangler';
import { deploymentPlan } from './deploy.mjs';
import { buildCatalogue, SET_CATALOGUE_METADATA } from './set-catalogue-data.mjs';

const require=createRequire(import.meta.url);
const wrangler=join(dirname(require.resolve('wrangler/package.json')),'bin/wrangler.js');
const api='https://api.tcgdex.net/v2';
const market='https://downloads.s3.cardmarket.com/productCatalog';
const maxStatementBytes=75_000;
const git=promisify(execFile);
const retryDelays=[2_000,5_000,12_000,25_000];

async function retryProvider(operation,delay=pause){
  for(let attempt=0;;attempt++){
    try{
      return await operation();
    }catch(error){
      if(attempt===retryDelays.length)throw error;
      await delay(retryDelays[attempt]);
    }
  }
}

export async function fetchProvider(url,{optional=false,format='json'}={}, {request=fetch,delay=pause}={}){
  const {hostname,pathname}=new URL(url);
  return retryProvider(async()=>{
    const response=await request(url,{signal:AbortSignal.timeout(45_000)});
    if(response.ok)return format==='bytes'?new Uint8Array(await response.arrayBuffer()):await response.json();
    if(optional&&[400,404].includes(response.status))return null;
    throw new Error(`HTTP ${response.status} from ${hostname}${pathname}`);
  },delay);
}

function run(executable,args,{capture=false}={}){
  const result=spawnSync(executable,args,{encoding:'utf8',stdio:capture?['ignore','pipe','inherit']:'inherit',maxBuffer:5*1024*1024});
  if(result.error)throw result.error;
  if(result.status!==0)throw new Error(`${executable.split('/').at(-1)} ${args.slice(-3).includes('--file')?'import':'command'} failed.`);
  return result.stdout;
}

async function sourceRevision(repository,branch){
  const ref=`refs/heads/${branch}`;
  // Public Git refs avoid GitHub's shared anonymous REST API rate limit.
  const {stdout}=await retryProvider(()=>git('git',['-c','credential.helper=','ls-remote','--exit-code','--refs',
    `https://github.com/${repository}.git`,ref],{timeout:30_000,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}}));
  const [sha,resolved]=stdout.trim().split('\t');
  if(resolved!==ref||!/^[a-f0-9]{40}$/.test(sha))throw new Error(`No immutable source revision for ${repository}.`);
  return sha;
}

async function fetchCatalogue(temporary){
  const [tcgRevision,regionalRevision]=await Promise.all([
    sourceRevision('tcgdex/cards-database','master'),sourceRevision('cardcorpus/pokemon-card-dataset','main'),
  ]);
  const archive=join(temporary,'tcgdex.tar.gz');
  await writeFile(archive,await fetchProvider(`https://codeload.github.com/tcgdex/cards-database/tar.gz/${tcgRevision}`,{format:'bytes'}));
  run('tar',['-xzf',archive,'-C',temporary,'--strip-components=1','--wildcards','*/data/*','*/data-asia/*']);
  const raw=`https://raw.githubusercontent.com/cardcorpus/pokemon-card-dataset/${regionalRevision}/v1`;
  const [marketGuide,marketProducts]=await Promise.all([
    fetchProvider(`${market}/priceGuide/price_guide_6.json`),
    fetchProvider(`${market}/productList/products_singles_6.json`),
  ]);
  const snapshot=await buildCatalogue({
    sourceRoot:temporary,
    download:(path,options)=>fetchProvider(`${api}/${path}`,options),
    loadSetArtwork:async category=>(await fetchProvider(`${raw}/sets/${category}.json`)).sets,
    loadRegional:async(_code,category)=>{
      const [sets,cards]=await Promise.all([fetchProvider(`${raw}/sets/${category}.json`),fetchProvider(`${raw}/cards/${category}.json`)]);
      return {sets:sets.sets,cards:cards.cards};
    },
    marketGuide,marketProducts,
  });
  console.log(`Catalogue ready: ${snapshot.docs.size} documents; Cardmarket ${snapshot.marketDate}; TCGdex ${tcgRevision.slice(0,8)}; CardCorpus ${regionalRevision.slice(0,8)}.`);
  return snapshot;
}

const literal=value=>`'${String(value).replaceAll("'","''")}'`;
function chunks(serialized){
  const parts=[];
  // Split at Unicode boundaries. SQL escaping can double the byte count.
  let part='',length=0;
  for(const symbol of serialized){
    const width=symbol==="'"?2:Buffer.byteLength(symbol);
    if(length+width>maxStatementBytes){parts.push(part);part='';length=0;}
    part+=symbol;length+=width;
  }
  if(part)parts.push(part);
  return parts;
}

export function createPublication(snapshot){
  if(!Number.isFinite(Date.parse(snapshot.publishedAt))||!Number.isFinite(Date.parse(snapshot.marketDate))
    ||snapshot.docs.size<4||!['index/en','index/ja','top-pulls'].every(path=>snapshot.docs.has(path)))
    throw new Error('The catalogue is incomplete.');
  const serialized=[...snapshot.docs].sort(([a],[b])=>a.localeCompare(b))
    .map(([path,doc])=>[path,JSON.stringify(doc)]);
  const generation=createHash('sha256').update(JSON.stringify(serialized)).update(snapshot.marketDate).digest('hex');
  const rows=serialized.flatMap(([path,payload])=>chunks(payload).map((part,index)=>
    `INSERT OR IGNORE INTO set_catalogue_documents VALUES(${literal(generation)},${literal(path)},${index},${literal(part)});`));
  const activate=`INSERT INTO set_catalogue_current (id,generation,published_at,market_date)
    SELECT 1,${literal(generation)},${literal(snapshot.publishedAt)},${literal(snapshot.marketDate)}
    WHERE (SELECT COUNT(*) FROM set_catalogue_documents WHERE generation=${literal(generation)})=${rows.length}
    ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,published_at=excluded.published_at,market_date=excluded.market_date
    WHERE excluded.published_at>set_catalogue_current.published_at AND excluded.market_date>=set_catalogue_current.market_date;`;
  return {generation,rows,activate};
}

async function publish(snapshot,configuration,temporary){
  const {generation,rows,activate}=createPublication(snapshot);
  const database=(args,capture=false)=>run(process.execPath,[wrangler,'d1','execute','PRICES_DB','--remote','--config',configuration,...args],{capture});
  const active=JSON.parse(database(['--command','SELECT generation FROM set_catalogue_current WHERE id=1','--json'],true))[0]?.results?.[0]?.generation;
  if(active===generation){console.log('The latest catalogue is already active.');return;}
  const file=join(temporary,'set-catalogue.sql');
  await writeFile(file,`${rows.join('\n')}\n`,{mode:0o600});
  database(['--file',file,'--yes']);
  database(['--command',activate]);
  const result=JSON.parse(database(['--command','SELECT generation FROM set_catalogue_current WHERE id=1','--json'],true))[0]?.results?.[0]?.generation;
  if(result!==generation)throw new Error('Catalogue validation did not activate this generation; prior data was retained.');
  // Retain the previous active generation. Never remove documents for the current generation.
  database(['--command',`DELETE FROM set_catalogue_documents WHERE generation!=${literal(generation)}
    AND generation NOT IN (SELECT generation FROM set_catalogue_current)${active?` AND generation!=${literal(active)}`:''}`]);
  console.log(`Published set catalogue ${generation.slice(0,12)}.`);
}

async function main(args){
  const [mode,argument]=args;
  if(args.length!==2||!['--output','--publish','--seed'].includes(mode)||!argument)
    throw new Error('Use --output FILE, --publish TARGET, or --seed CONFIG.');
  const temporary=await mkdtemp(join(tmpdir(),'monstertrade-catalogue-'));
  try{
    if(mode==='--seed'){
      const config=resolve(argument);
      const currentFormat=`SELECT 1 AS ready FROM set_catalogue_current AS c
        JOIN set_catalogue_documents AS d ON d.generation=c.generation
        WHERE c.id=1 AND d.path='metadata' AND d.position=0 AND d.payload=${literal(JSON.stringify(SET_CATALOGUE_METADATA))}`;
      const result=run(process.execPath,[wrangler,'d1','execute','PRICES_DB','--remote','--config',config,
        '--command',currentFormat,'--json'],{capture:true});
      if(JSON.parse(result)[0]?.results?.length)return;
      await publish(await fetchCatalogue(temporary),config,temporary);
      return;
    }
    if(mode==='--output'){
      const snapshot=await fetchCatalogue(temporary);
      await writeFile(resolve(argument),JSON.stringify({...snapshot,docs:[...snapshot.docs]}),{mode:0o600});
      return;
    }
    if(!['production','staging'].includes(argument)||process.env.DEPLOY_TARGET!==argument)throw new Error('Catalogue publication environment mismatch.');
    const {rawConfig}=experimental_readRawConfig({config:resolve('wrangler.jsonc')});
    const {config}=deploymentPlan(rawConfig,process.env,argument==='staging'?['--staging']:[]);
    const configuration=join(temporary,'wrangler.json');
    await writeFile(configuration,JSON.stringify(config),{mode:0o600});
    await publish(await fetchCatalogue(temporary),configuration,temporary);
  }finally{await rm(temporary,{recursive:true,force:true});}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  main(process.argv.slice(2)).catch(error=>{console.error(`Catalogue update failed: ${error.message}`);process.exitCode=1;});
}
