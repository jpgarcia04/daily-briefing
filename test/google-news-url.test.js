import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  googleNewsArticleId,
  urlInsideId,
  parseBatchExecute,
  resolveGoogleNewsUrl,
} from '../src/sources/google-news.js';

const NEW_ID =
  'CBMi_AFBVV95cUxNNmlGM3FMT3FGR1BPQ0cxWDd4bXppd1p0dnlaWFFTcTRyTGotM2pvdEltMkVDa0tMUXZRa3RTejUxdFVsNHhvSmxRWHN1Rm9TRFd3WEhvcms5SWt2YWN6dUNSY3ZMNGtmSENpX2lCN3RmWHdfTGdaYS0wUFdsanRYTkpGcTRFa0xrUXY0dG14MHNxS1FxTC1xZEZYUHU1Uk9FWGhNVTFzUmJiTHdVRV9vZzJiWVJ4dzFIMVRSVWU3b01WZjFHV3RlWjNQYjVwOGxnYmxTMmhDY2pKaGxKX0dKSGZBaDIzR2lsdjR5SnNQMEJEbjFEOVdXeDhsV1I';

/** An id in the older format: a protobuf that holds the URL as plain bytes. */
function oldId(url) {
  const bytes = Buffer.concat([Buffer.from([0x08, 0x13, 0x22, url.length]), Buffer.from(url), Buffer.from([0xd2, 0x01, 0x00])]);
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

test('google news link: id from rss and web links, nothing for other sites', () => {
  assert.equal(googleNewsArticleId(`https://news.google.com/rss/articles/${NEW_ID}?oc=5`), NEW_ID);
  assert.equal(googleNewsArticleId('https://news.google.com/articles/abc-_1?hl=es'), 'abc-_1');
  assert.equal(googleNewsArticleId('https://example.com/rss/articles/abc'), null);
  assert.equal(googleNewsArticleId('no es una url'), null);
});

test('google news link: old ids carry the URL, new ones do not', () => {
  assert.equal(urlInsideId(oldId('https://www.marca.com/futbol/barcelona.html')), 'https://www.marca.com/futbol/barcelona.html');
  assert.equal(urlInsideId(NEW_ID), null);
});

test('google news link: publisher URL out of the batchexecute reply', () => {
  const reply = `)]}'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"https://www.sport.es/es/noticias/barca/x.html\\",1]",null,null,null,"generic"],["di",42],["af.httprm",41,"1",3]]\n`;
  assert.equal(parseBatchExecute(reply), 'https://www.sport.es/es/noticias/barca/x.html');
  assert.equal(parseBatchExecute(')]}\'\n\n[["er",null,null,null,null,400]]'), null);
});

test('google news link: page signature, then lookup; any failure gives null', async () => {
  const calls = [];
  const ok = async (url, init) => {
    calls.push({ url: String(url), body: init?.body });
    if (String(url).includes('/articles/')) {
      return new Response('<c-wiz><div jscontroller="x" data-n-a-sg="SIG123" data-n-a-ts="1765800000"></div></c-wiz>');
    }
    return new Response(`)]}'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"https://elpais.com/a.html\\",1]",null,null,null,"generic"]]`);
  };
  const url = await resolveGoogleNewsUrl(`https://news.google.com/rss/articles/${NEW_ID}?oc=5`, { fetchImpl: ok, gapMs: 0 });
  assert.equal(url, 'https://elpais.com/a.html');
  assert.equal(calls.length, 2);
  const req = JSON.parse(JSON.parse(decodeURIComponent(calls[1].body.slice('f.req='.length)))[0][0][1]);
  assert.equal(req[2], NEW_ID);
  assert.equal(req[3], 1765800000);
  assert.equal(req[4], 'SIG123');

  const noSignature = async () => new Response('<html>consent</html>');
  assert.equal(await resolveGoogleNewsUrl(`https://news.google.com/rss/articles/${NEW_ID}`, { fetchImpl: noSignature, gapMs: 0 }), null);
  const down = async () => new Response('no', { status: 429 });
  assert.equal(await resolveGoogleNewsUrl(`https://news.google.com/rss/articles/${NEW_ID}`, { fetchImpl: down, gapMs: 0 }), null);
  assert.equal(await resolveGoogleNewsUrl('https://www.marca.com/x', { fetchImpl: ok, gapMs: 0 }), null);
});
