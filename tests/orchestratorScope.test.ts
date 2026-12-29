import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { runProcess } from '../orchestrator/runner/process.ts'
import { loadApprovedScope, parseScope, assertScopeBundle, assertDiffScope, assertSafeWorktreePaths, assertWorktreeStatus } from '../orchestrator/runner/scope.ts'

const id = '11111111-1111-4111-8111-111111111111'
const pid = '22222222-2222-4222-8222-222222222222'
const raw = {project:'FOR', repository:'ShurexBRT/Forge', role:'Builder', ticketKey:'FOR-53', ticketId:id, projectId:pid, allowedFiles:['src/a.ts','src/b.ts']}
const scope = () => parseScope(raw, {project:'FOR',repository:'ShurexBRT/Forge'}, 'FOR-53')
const bundle = {project:{key:'FOR',id:pid}, ticket:{id,project_id:pid,ticket_number:53},agent:{role:'Builder'}}
test('missing, empty, malformed, ambiguous and wrong-scope manifests fail closed',()=>{
 for (const invalid of [null,{}, {...raw,allowedFiles:[]},{...raw,allowedFiles:['../x']},{...raw,allowedFiles:['src/a.ts','src/A.ts']},{...raw,allowedFiles:['src/a.ts','SRC/b.ts']},{...raw,allowedFiles:['src','src/a.ts']},{...raw,allowedFiles:['src/NUL.txt']},{...raw,allowedFiles:['src/a.ts:secret']},{...raw,allowedFiles:['.git/config']},{...raw,role:'QA'},{...raw,ticketKey:'FOR-52'}]) {
  assert.throws(()=>parseScope(invalid,{project:'FOR',repository:'ShurexBRT/Forge'},'FOR-53'))
 }
})
test('approved scope cannot be expanded, binds exact ticket identity',()=>{
 const s=scope(); assert.doesNotThrow(()=>assertScopeBundle(s,bundle)); assert.throws(()=>assertScopeBundle(s,{...bundle,ticket:{...bundle.ticket,id:pid}})); assert.throws(()=>assertScopeBundle(s,{...bundle,agent:{role:'QA'}})); assert.throws(()=>Reflect.apply(Array.prototype.push,s.allowedFiles,['src/evil.ts']))
})
test('actual Git diff rejects out-of-scope changes, both rename paths, symlinks, and malformed output',()=>{
 const dir=mkdtempSync(join(tmpdir(),'forge53-')); const git=(...args:string[])=>execFileSync('git',['-C',dir,...args],{encoding:'utf8'})
 try {
 git('init','-q'); git('config','user.email','local@example.invalid'); git('config','user.name','Local test')
 mkdirSync(join(dir,'src')); writeFileSync(join(dir,'src/a.ts'),'old'); git('add','.'); git('commit','-qm','base')
 writeFileSync(join(dir,'src/a.ts'),'new'); git('add','.'); const diff=()=>git('diff','--cached','--raw','-z','--no-renames','--no-abbrev')
 assert.doesNotThrow(()=>assertDiffScope(scope(),diff()))
 writeFileSync(join(dir,'src/evil.ts'),'bad'); git('add','.'); assert.throws(()=>assertDiffScope(scope(),diff())); git('reset','-q','HEAD'); rmSync(join(dir,'src/evil.ts')); git('checkout','--','src/a.ts')
 git('mv','src/a.ts','src/evil.ts'); assert.throws(()=>assertDiffScope(scope(),diff())); git('reset','--hard','-q','HEAD')
 if (process.platform !== 'win32') {
   symlinkSync('a.ts',join(dir,'src/b.ts')); git('add','.'); assert.throws(()=>assertDiffScope(scope(),diff()))
 }
 assert.throws(()=>assertDiffScope(scope(),':000000 120000 '+ '0'.repeat(40) +' '+ 'a'.repeat(40) +' A\0src/b.ts\0'))
 assert.throws(()=>assertDiffScope(scope(),'truncated')); assert.throws(()=>assertDiffScope(scope(),''))
 } finally { rmSync(dir,{recursive:true,force:true}) }
})
test('worktree check detects symlink traversal and accepts missing intended files',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'forge53-tree-'))
 try { mkdirSync(join(dir,'src')); await assertSafeWorktreePaths(scope(),dir); rmSync(join(dir,'src'),{recursive:true}); symlinkSync(tmpdir(),join(dir,'src'),process.platform==='win32'?'junction':'dir'); await assert.rejects(assertSafeWorktreePaths(scope(),dir)) }
 finally {rmSync(dir,{recursive:true,force:true})}
})

test('status validation catches post-check drift before git add; only untracked runner artifacts exempt',()=>{
 assert.doesNotThrow(()=>assertWorktreeStatus(scope(),' M src/a.ts\0?? .forge-worker-result.json\0'))
 for (const bad of ['?? package.json\0',' M src/a.ts\0?? src/evil.ts\0','A  .forge-worker-result.json\0','?? .forge-worker-result.json\0',' M src/a.ts','UU src/a.ts\0']) assert.throws(()=>assertWorktreeStatus(scope(),bad))
})

test('exact output preserves NUL and whitespace, refuses invalid UTF-8 and overflow',async()=>{
 const run = (script:string)=>runProcess(process.execPath, ['-e',script],process.cwd(),new AbortController().signal,undefined,10000,'exact')
 assert.equal(await run("process.stdout.write(' M src/a.ts\\0')"),' M src/a.ts\0')
 await assert.rejects(run('process.stdout.write(Buffer.from([255]))'))
 await assert.rejects(run("process.stdout.write('a'.repeat(1048577))"))
})

test('scope file must be absolute and outside the operator repository',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'forge53-manifest-'))
 try {
  const repo=join(dir,'repo'); mkdirSync(repo)
  const inside=join(repo,'scope.json'); const outside=join(dir,'scope.json')
  writeFileSync(inside,JSON.stringify(raw)); writeFileSync(outside,JSON.stringify(raw))
  const expected={project:'FOR',repository:'ShurexBRT/Forge'}
  await assert.rejects(loadApprovedScope(undefined,repo,expected,'FOR-53'))
  await assert.rejects(loadApprovedScope(inside,repo,expected,'FOR-53'))
  assert.equal((await loadApprovedScope(outside,repo,expected,'FOR-53')).ticketId,id)
 } finally {rmSync(dir,{recursive:true,force:true})}
})
