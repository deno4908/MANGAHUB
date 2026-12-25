import {test} from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {createStandbyWorker} from './standby-worker.js';
if (!globalThis.crypto) globalThis.crypto=webcrypto;
const env={VPS_ONLY:'true',BACKUP_ORIGIN:'https://standby.mangahub.cloud',STANDBY_ORIGIN_SECRET:'fixture-private-hop'};

test('new domain source binding reaches only the private VPS policy hop, with no Vercel or health probes',async()=>{
  const calls=[];
  const worker=createStandbyWorker(async(request)=>{
    calls.push(request);
    assert.equal(request.url,'https://standby.mangahub.cloud/internal/source-access');
    assert.equal(request.headers.get('Authorization'),'Bearer fixture');
    assert.equal(request.headers.get('X-MangaHub-Origin-Secret'),env.STANDBY_ORIGIN_SECRET);
    return Response.json({enabled:true,allowed:true});
  },Date.now,()=>null,'mangahub.cloud');
  const response=await worker.fetch(new Request('https://api.mangahub.cloud/api/site-access',{headers:{Authorization:'Bearer fixture'}}),env,{});
  assert.equal(response.status,200);
  assert.equal(calls.length,1);
});
test('new domain mutation is submitted once with canonical CORS and its own cookie scope',async()=>{
  let calls=0;
  const worker=createStandbyWorker(async(request)=>{
    calls++;
    assert.equal(request.url,'https://standby.mangahub.cloud/auth/refresh');
    assert.equal(request.headers.get('Origin'),'https://mangahub.cloud');
    return new Response(null,{headers:{'Access-Control-Allow-Origin':'https://mangahub.cloud','Set-Cookie':'mh_refresh_token=fixture; Secure; HttpOnly; Path=/auth'}});
  },Date.now,()=>null,'mangahub.cloud');
  const response=await worker.fetch(new Request('https://auth.mangahub.cloud/auth/refresh',{method:'POST',headers:{Origin:'https://anime.mangahub.cloud','X-MangaHub-CSRF':'1'},body:'{}'}),env,{});
  assert.equal(response.headers.get('Access-Control-Allow-Origin'),'https://anime.mangahub.cloud');
  assert.match(response.headers.get('Set-Cookie'),/HttpOnly/);
  assert.doesNotMatch(response.headers.get('Set-Cookie'),/mangahub\.art/);
  assert.equal(calls,1);
});
test('new domain rejects unsigned internal paths and lookalike hosts without making any upstream request',async()=>{
  const worker=createStandbyWorker(()=>{throw new Error('No upstream request expected');},Date.now,()=>null,'mangahub.cloud');
  for (const url of ['https://standby.mangahub.cloud/internal/source-access','https://api.mangahub.cloud/internal/router-health','https://mangahub.cloud.evil.test/']) {
    assert.equal((await worker.fetch(new Request(url),env,{})).status,404);
  }
});
