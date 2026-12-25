import {test} from 'node:test';
import assert from 'node:assert/strict';
import {realpath,readFile,writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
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
 const dir=await mkdtemp(join(await realpath(tmpdir()),'kibi-board-'));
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
 assert.equal(after.project.deviceVariant,'auto');
 assert.equal((await store.setDeviceVariant({boardId:v})).project.deviceVariant,'auto');
 assert.equal((await store.setDeviceVariant({boardId:v,variant:'speaker'})).project.deviceVariant,'auto');
 assert.match((await store.readSource('kibi_device_config.h')).content,/#define KIBI_DEVICE_HAS_SPEAKER 1/);
 assert.equal(profile.capabilities.audioOutput.baseSupport,true);
 assert.equal(profile.capabilities.microphone.baseSupport,true);
 assert.equal(profile.capabilities.voiceButton.event,'InputKind::Voice');
 await assert.rejects(store.setDeviceVariant({boardId:ds,variant:'auto'}));
 await assert.rejects(store.setDeviceVariant({boardId:v,variant:'unknown'}));
 await assert.rejects(store.setDeviceVariant({boardId:'unknown',variant:'basic'}));
 await assert.rejects(store.installPublicDeviceModule({expectedProjectId:id,id:'xiaozhi'}),/MODULE_INPUT/);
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
 const data=entries.map(([name])=>name==='app'?Buffer.from('KIBI-STUDIO/0.3.3/v32'):Buffer.alloc(name==='boot_app0'?8192:32));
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

test('local auto audio, microphone button and personal Xiaozhi service use the protected SDK',async t=>{
 const release=JSON.parse(await file('release.json'));
 const files=verifyKit(release,JSON.parse(await file('kibi-studio-local.manifest.json')),await file(release.archive));
 const dir=await mkdtemp(join(await realpath(tmpdir()),'kibi-audio-'));
 t.after(()=>rm(dir,{force:true,recursive:true}));
 for(const {path,bytes} of files){
  if(/^resources\/(native-sdk|libraries)\//.test(path)&&!path.includes('/kibi-xiaozhi/'))continue;
  await mkdir(dirname(join(dir,path)),{recursive:true});
  await writeFile(join(dir,path),bytes);
 }
 const load=p=>import(pathToFileURL(join(dir,p)));
 const {createWorkspace}=await load('src/workspace.mjs');
 const {createProjectStore}=await load('src/project-store.mjs');
 const {createDeviceModuleService}=await load('src/device-modules.mjs');
 const {createStudioAccount}=await load('src/studio-account.mjs');
 const {saveDeviceVariant}=await load('web/settings.js');
 const workspace=await createWorkspace({root:dir});
 const id=await workspace.create({name:'Voice'});
 const store=await createProjectStore({root:dir,projectId:id});
 const account=await createStudioAccount({root:dir,apiBase:null,fetchImpl:()=>assert.fail('No external service should be called')});
 await assert.rejects(account.connect({}),{code:'account_server_required'});
 await account.close();
 await store.saveSettings({api:{baseUrl:'https://example.invalid/',key:'private-test-key'}});
 await saveDeviceVariant({boardId:v,variant:'auto',operation:{},scope:{isCurrent:()=>true,dispatch:(_,callback)=>callback()},api:(_,req)=>store.setDeviceVariant(req.body),refresh:()=>store.getState(),invalidateFlash:()=>{}});
 const modules=createDeviceModuleService({root:dir,getProjectFiles:async()=>({projectId:id,files:(await store.getAgentContext()).files}),installModule:input=>store.installPublicDeviceModule(input)});
 assert.equal((await modules.status()).modules[0].compatible,true);
 await modules.enable('xiaozhi',{guard:async()=>{}});
 assert.equal((await store.getState()).configuration.apiConfigured,false);
 await assert.rejects(store.getBuildConfiguration(),/Wi-Fi/);
 await store.saveSettings({wifi:{ssid:'Kibi-Diagnostic',password:'test-only-123'}});
 await assert.rejects(store.getBuildConfiguration(),/Kibi Server/);
 for(const baseUrl of ['http://example.org/','https://user@example.org/','https://example.org:8080','https://example.org/../','https://example.org/a?b','https://example.org/#token'])
  await assert.rejects(store.saveSettings({api:{baseUrl}}),/HTTPS/);
 await assert.rejects(store.saveSettings({api:{baseUrl:'https://example.org/',key:'wrong'}}),/HTTPS/);
 await store.saveSettings({api:{baseUrl:'https://personal.invalid/kibi/'}});
 const cfg=await store.getBuildConfiguration();
 assert.equal(cfg.api_key,'');assert.equal(cfg.api_base_url,'https://personal.invalid/kibi/');
 const ctx=await store.getAgentContext();
 assert.deepEqual(ctx.hardwareIssues,[]);
 assert.equal(ctx.configuration.xiaozhi,true);assert.equal(ctx.configuration.apiConfigured,true);
 assert.doesNotMatch(JSON.stringify(ctx),/personal\.invalid|private-test-key/);
 assert.match((await store.readSource('project.ino')).content,/#define KIBI_XIAOZHI_API_BASE KIBI_SERVICE_API_BASE_URL/);
 assert.match((await store.readSource('app_core.h')).content,/InputKind::Voice/);
 assert.match((await store.readSource('Feature.h')).content,/digitalRead\(Board::kVoice\)==HIGH/);
 assert.doesNotMatch((await store.readSource('kibi_xiaozhi_client.h')).content,/sldvkibi\.ru/);
 const lib=join(dir,'resources/native-sdk/kibi-xiaozhi/KibiOpus');
 const provenance=JSON.parse(await readFile(join(lib,'provenance.json')));
 for(const entry of provenance.files)assert.equal(digest(await readFile(join(lib,entry.path))),entry.sha256);
 await store.removeSettings('api');
 await assert.rejects(store.getBuildConfiguration(),/Kibi Server/);
 await store.setDeviceVariant({boardId:ds,variant:'speaker'});
 assert.deepEqual((await store.setDeviceVariant({boardId:v})).hardwareIssues,[]);
});
