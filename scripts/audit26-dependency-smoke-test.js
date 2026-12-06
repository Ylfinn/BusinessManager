const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');const root=process.env.BUSINESS_MANAGER_REVIEW_SOURCE_ROOT||path.resolve(__dirname,'..');
// A locally available module must not hide a missing clean-install lock entry.
// Inspect the declared direct graph before loading any installed dependency.
for(const entry of fs.readdirSync(path.join(root,'vendor'),{withFileTypes:true}).filter(entry=>entry.isDirectory())){
  const prefix='vendor/'+entry.name,base=path.join(root,prefix),manifestPath=path.join(base,'package.json');
  if(!fs.existsSync(manifestPath))continue;
  const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8')),lock=JSON.parse(fs.readFileSync(path.join(base,'package-lock.json'),'utf8'));
  for(const section of ['dependencies','devDependencies'])for(const [name,requested]of Object.entries(manifest[section]||{})){
    assert.equal(lock.packages?.['']?.[section]?.[name],requested,prefix+' lock does not reflect declared '+name);
    const locked=lock.packages?.['node_modules/'+name];
    assert(locked?.version&&locked.resolved&&locked.integrity,prefix+' lacks the pinned package record for '+name);
  }
}
(async()=>{const results=[];for(const p of ['cloud/worker','cloud/dashboard','cloud/site','cloud/release-gateway']){const base=path.join(root,p,'node_modules/sharp'),sharp=require(base);const image=await sharp(Buffer.from('<svg width="8" height="8" xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8" fill="red"/></svg>')).png().toBuffer();const meta=await sharp(image).metadata();assert.equal(meta.width,8);assert.equal(meta.height,8);results.push({prefix:p,sharp:require(path.join(base,'package.json')).version,rsvg:sharp.versions.rsvg,vips:sharp.versions.vips,bytes:image.length});}
for(const p of ['cloud/dashboard','cloud/site']){const base=path.join(root,p,'node_modules/source-map-js'),{SourceMapGenerator,SourceMapConsumer}=require(base),map=new SourceMapGenerator({file:'test.js'});map.addMapping({generated:{line:1,column:0},original:{line:2,column:3},source:'input.js'});const consumer=new SourceMapConsumer(map.toJSON());assert.deepEqual(consumer.originalPositionFor({line:1,column:0}),{source:'input.js',line:2,column:3,name:null});results.push({prefix:p,sourceMap:require(path.join(base,'package.json')).version,mappingRoundtrip:true});}
console.log(JSON.stringify(results,null,2));})().catch(e=>{console.error(e);process.exitCode=1});
