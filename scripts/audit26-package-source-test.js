'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const arg=name=>{const at=process.argv.indexOf(name);assert(at>=0,`Missing ${name}`);return process.argv[at+1];};
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
(async()=>{
  const freeze=JSON.parse(fs.readFileSync(arg('--freeze'),'utf8')),build=JSON.parse(fs.readFileSync(arg('--build-result'),'utf8')),root=arg('--install-root');
  const asar=await import('../vendor/builder-runtime/node_modules/@electron/asar/lib/asar.js'),results=[];
  for(const [name,source] of Object.entries({'launcher.js':'launcher-src/launcher.js','maintenance-journal.js':'src/shared/maintenance-journal.js','update-data-contract.js':'src/shared/update-data-contract.js','installed-launcher.js':'src/shared/installed-launcher.js'})){
    assert.equal(sha(fs.readFileSync(path.join(root,'launcher','resources','app',name))),freeze.files[source],`installed launcher ${name} differs from frozen source`);
  }
  for(const row of build.results){
    assert.equal(sha(fs.readFileSync(row.file)),row.sha256,'installer bytes changed');
    const slot=path.join(root,'versions',row.version),archive=path.join(slot,'resources','app.asar');assert(fs.existsSync(archive));
    const checked=[];
    // Electron-builder omits TypeScript declarations; they are checked in the
    // frozen source manifest, while every runtime asset must exist in ASAR.
    for(const [file,hash]of Object.entries(freeze.files).filter(([file])=>(file.startsWith('src/')||file.startsWith('database/'))&&!file.endsWith('.d.ts'))){
      assert.equal(sha(asar.extractFile(archive,file.split('/').join(path.sep))),hash,`${row.version}: installed ${file} differs from frozen source`);checked.push(file);
    }
    const manifest=JSON.parse(asar.extractFile(archive,'package.json'));
    assert.equal(manifest.version,row.version);
    results.push({version:row.version,mode:row.mode,installerSha256:row.sha256,asarSha256:sha(fs.readFileSync(archive)),checked});
  }
  const output=path.join(path.dirname(root),'installed-source-verification.json');
  fs.writeFileSync(output,JSON.stringify({passed:true,freezeSha256:sha(fs.readFileSync(arg('--freeze'))),results},null,2));
  console.log('AUDIT26_INSTALLED_SOURCE_PASS '+output);
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
