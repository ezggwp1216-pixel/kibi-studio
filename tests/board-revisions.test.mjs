import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {verifyKit} from '../bootstrap.mjs';

const root=new URL('../',import.meta.url);
const ds='kibi-ds02-s3-16m', v='kibi-v32-s3-16m';
const digest=b=>createHash('sha256').update(b).digest('hex');
const file=f=>readFile(new URL(f,root));

test('Studio board selection, local-only V3.2, SDK and install identity',async t=>{
 const release=JSON.parse(await file('release.json'));
 const manifest=await file('kibi-studio-local.manifest.json');
 assert.equal(release.manifestSha256,digest(manifest));
 const files=verifyKit(release,JSON.parse(manifest),await file(release.archive));
 const dir=await mkdtemp(join(tmpdir(),'kibi-board-'));
 t.after(()=>rm(dir,{force:true,recursive:true}));
 for(const {path,bytes} of files){
  if(path.startsWith('resources/')&&!/^resources\/(?:board(?:-v32)?|device-contract)\.json$/.test(path))continue;
  await mkdir(dirname(join(dir,path)),{recursive:true});
  await writeFile(join(dir,path),bytes);
 }
 const load=p=>import(pathToFileURL(join(dir,p)));
 const {createWorkspace}=await load('src/workspace.mjs');
 const {createProjectStore}=await load('src/project-store.mjs');
 const {createRemoteBuildService}=await load('src/remote-build-service.mjs');
 const {currentBuildStatus}=await load('web/app.js');
 const {loadLocalInstallSource}=await load('web/local-install-source.js');
 const workspace=await createWorkspace({root:dir});
 const id=await workspace.create({name:'Board test'});
 const store=await createProjectStore({root:dir,projectId:id});
 const before=await store.getState();
 assert.equal(before.project.boardId,ds);
 assert.deepEqual(before.hardwareIssues,[]);
 const after=await store.setDeviceVariant({boardId:v,variant:'basic'});
 assert.equal(after.project.boardId,v);
 assert.deepEqual(after.hardwareIssues,[]);
 assert.equal(after.configuration.revision,before.configuration.revision+1);
 assert.notEqual(after.sourceHash,before.sourceHash);
 assert.equal((await workspace.get(id)).boardId,v);
 assert.match((await store.readSource('kibi_device_config.h')).content,/#define KIBI_V32 1/);
 const profile=(await store.getAgentContext()).board;
 assert.deepEqual([profile.buttons.plusGPIO,profile.pins.touch.irq,profile.pins.audio.amplifierEnable],[0,2,38]);
 const archive=await store.exportFiles();
 assert.equal(JSON.parse(archive.find(f=>f.path==='board.json').content).id,v);
 await assert.rejects(store.setDeviceVariant({boardId:v,variant:'speaker'}));
 await assert.rejects(store.setDeviceVariant({boardId:'unknown',variant:'basic'}));
 await assert.rejects(store.installPublicDeviceModule({expectedProjectId:id,id:'xiaozhi'}),/Xiaozhi/);
 const remote=createRemoteBuildService({root:store.root,client:{}});
 await assert.rejects(remote.start({boardId:v,projectId:id,sourceDir:store.sourceDir}),/V3.2/);
 const build={boardId:v,id:'id1',projectId:id,status:'succeeded',sourceRevision:after.revision,sourceHash:after.sourceHash,configurationRevision:after.configuration.revision,maxAppBytes:4194304,artifacts:[{name:'app.bin',size:3000000,sha256:'a'.repeat(64),offset:65536}]};
 assert.equal(currentBuildStatus({...after,build}).ready,true);
 assert.equal(currentBuildStatus({...after,build:{...build,boardId:ds}}).ready,false);
 await store.setBuild(build);
 const restored=await store.setDeviceVariant({variant:'speaker',boardId:ds});
 assert.equal(restored.build,null);
 assert.equal(restored.project.deviceVariant,'speaker');
 assert.deepEqual(restored.hardwareIssues,[]);
 assert.equal((await store.getAgentContext()).board.pins.buttons.plus,40);
 const entries=[['bootloader',0],['partitions',0x8000],['boot_app0',0xe000],['app',0x10000]];
 const data=entries.map(([name])=>name==='app'?Buffer.from('KIBI-STUDIO/0.3.2/v32'):Buffer.alloc(name==='boot_app0'?8192:32));
 const chosen=entries.map(([short,offset],i)=>({kind:short==='boot_app0'?'otadata':short,name:short+'.bin',offset,size:data[i].length,sha256:digest(data[i]),url:'/api/configurator/jobs/id1/files/'+short+'.bin'}));
 const fx=(jobBoard,manifestBoard,matchingLayout=false)=>{
  const man={boardId:manifestBoard,chip:'ESP32-S3',chipId:9,flashBytes:16777216,maxAppBytes:4194304,mode:'full',version:'id1',files:chosen};
  const layout={app:{size:4194304},partitions:[{type:0,subtype:16,size:4194304},{type:1,subtype:0,size:8192}]};
  const fetcher=async u=>new Response(u.endsWith('/manifest')?JSON.stringify(man):data[chosen.findIndex(x=>u.endsWith('/'+x.name))]);
  const flasherApi={
   loadApplication:async(_f,boardId)=>({boardId,mode:'app',files:[{...chosen[3],data:data[3]}]}),
   loadManifest:async(url,get)=>{await get(url);return {...man,files:chosen.map((entry,i)=>({...entry,data:data[i]}))};}
  };
  return loadLocalInstallSource({job:{...build,boardId:jobBoard,artifacts:chosen},device:{chip:man.chip,flashBytes:man.flashBytes,partitions:matchingLayout?layout.partitions:[]},fetcher,flasherApi,parsePartitions:()=>layout,validateLocalPartitions:x=>x});
 };
 for(const appOnly of [true,false]){
  assert.equal((await fx(v,v,appOnly)).boardId,v);
  await assert.rejects(fx(v,ds,appOnly));
  await assert.rejects(fx(ds,ds,appOnly));
 }
});
