// Build the unscoped npm distribution without installing the contributor toolchain.
import {realpathSync,readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync, chmodSync, mkdtempSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
import {join,resolve} from 'node:path'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
const root=fileURLToPath(new URL('../',import.meta.url))
process.chdir(root)
const manifest=JSON.parse(readFileSync('release/npm/package.json'))
const read=p=>readFileSync(p,'utf8')
const tools=resolve(process.env.MCPFS_BUILD_MODULES||'node_modules')
for(const [name,expected] of Object.entries({'typescript':'5.9.3','@types/node':'22.20.8','undici-types':'6.21.0'})){
  // pnpm keeps @types/node's transitive dependency alongside that package.
  const location=name==='undici-types'
    ? createRequire(join(tools,'@types/node/package.json')).resolve('undici-types/package.json',{paths:[realpathSync(join(tools,'@types/node'))]})
    : join(tools,name,'package.json')
  assert.equal(JSON.parse(read(location)).version,expected,name)
}
mkdirSync('dist',{recursive:true})
const out=mkdtempSync(join(root,'dist','release-'))
const imports={'@cloud-mcpfs/core':'../core/index.js','@cloud-mcpfs/sdk':'../sdk/index.js','@cloud-mcpfs/sdk/node':'../sdk/self-hosted.js'}
for(const pkg of ['core','sdk','cli']){
  const dir=join(out,'src',pkg)
  mkdirSync(dir,{recursive:true})
  for(const file of readdirSync('packages/'+pkg+'/src')){
    assert.match(file,/^[a-z0-9-]+\.ts$/)
    const code=read('packages/'+pkg+'/src/'+file)
      .replace(/(from |import\()"(.*?)"/g,(_,op,id)=>op+JSON.stringify(imports[id]||id.replace(/\.ts$/,'.js')))
      .replace('serverInfo: { name: "cloud-mcpfs", version: "1.0.0" }','serverInfo: { name: "cloud-mcpfs", version: "'+manifest.version+'" }')
    assert.ok(!code.includes('@cloud-mcpfs/'),file)
    writeFileSync(join(dir,file),code)
  }
}
writeFileSync(join(out,'src/index.ts'),'export * from "./sdk/index.js";\nexport * from "./sdk/self-hosted.js";\n')
for(const file of ['LICENSE','llms.txt','llms-install.md','CHANGELOG.md']) copyFileSync(file,join(out,file))
mkdirSync(join(out,'docs'))
for(const file of ['QUICKSTART.md','FAQ.md','INTEGRATIONS.md','AGENT-MEMORY.md','CAPABILITY-MATRIX.md']){
  const source=read(join('docs',file))
  const linked=source.replace(/\]\(\.\.\/([^)]+)\)/g,(_,path)=>'](https://github.com/Amon20044/cloud-mcpfs/blob/main/'+path+')')
  writeFileSync(join(out,'docs',file),linked)
}
for(const file of ['package.json','README.md']) copyFileSync('release/npm/'+file,join(out,file))
const config={extends:'../../tsconfig.base.json',compilerOptions:{
  module:'NodeNext',moduleResolution:'NodeNext',rootDir:'src',outDir:'dist',
  declarationMap:false,sourceMap:false,types:['node'],typeRoots:[join(tools,'@types')]
},include:['src/**/*.ts']}
writeFileSync(join(out,'tsconfig.json'),JSON.stringify(config))
execFileSync(process.execPath,[join(tools,'typescript/bin/tsc'),'-p',out],{stdio:'inherit'})
chmodSync(join(out,'dist/cli/index.js'),0o755)
execFileSync('npm',['pack','--offline','--ignore-scripts','--pack-destination',join(root,'dist'),'--silent'],{cwd:out,stdio:'inherit'})
