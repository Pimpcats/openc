'use strict';
// Lightweight assertions for the pure helpers in sms-gateway.js (no network).
const assert = require('assert');
const g = require('../scripts/sms-gateway.js');

let pass = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  pass++;
}

// fiberSumsTo100
ok('fiber 100% cotton', g.fiberSumsTo100('100% Cotton'));
ok('fiber 60/40', g.fiberSumsTo100('60% cotton, 40% polyester'));
ok('fiber 60/30 fails', !g.fiberSumsTo100('60% cotton, 30% polyester'));
ok('fiber none fails', !g.fiberSumsTo100('cotton'));

// country validation
ok('USA real', g.isRealCountry('USA'));
ok('United States real', g.isRealCountry('United States'));
ok('made-in strip', g.isRealCountry(g.extractCountry('Made in USA')));
ok('Wakanda not real', !g.isRealCountry('Wakanda'));

// SKU + style code
ok('style code', g.makeStyleCode('Linen Wrap Dress') === 'LINE-WRAP');
ok('sku format', g.makeSku('LINE-WRAP', 'Sage Green', 'M') === 'LINE-WRAP-SAGEGR-M');

// yes / cancel detection
ok('yes', g.isYes('YES'));
ok('yes punctuated', g.isYes('  yes! '));
ok('not yes', !g.isYes('yes please change the price'));
ok('cancel', g.isCancel('cancel'));

// listing intent
ok('intent shopify', g.looksLikeListingIntent('List this on Shopify, wholesale $45'));
ok('intent wholesale', g.looksLikeListingIntent('new product, wholesale 40'));
ok('no intent', !g.looksLikeListingIntent('what were my sales yesterday?'));

// splitSms
const short = 'hello world';
ok('split short = 1 part', g.splitSms(short).length === 1);
const long = ('This is a sentence. ').repeat(120); // ~2400 chars
const parts = g.splitSms(long);
ok('split long > 1 part', parts.length > 1);
ok('split parts under limit', parts.every((p) => p.length <= 1550));

// validateDraft — happy path
const goodDraft = {
  title: 'Linen Wrap Dress',
  wholesalePrice: 45,
  sizes: ['S', 'M', 'L'],
  colors: ['Sage'],
  fiber: '100% Linen',
  origin: 'Made in USA',
  visionConfidence: 'high',
  labelOnlyRegulated: false,
};
ok('good draft validates', g.validateDraft(goodDraft).ok === true);

// validateDraft — missing price + bad fiber
const badDraft = Object.assign({}, goodDraft, { wholesalePrice: null, fiber: '60% cotton' });
const v = g.validateDraft(badDraft);
ok('bad draft fails', v.ok === false);
ok('bad draft asks', /wholesale price/i.test(v.askText));

// validateDraft — reshoot gate
const reshoot = Object.assign({}, goodDraft, { labelOnlyRegulated: true, visionConfidence: 'low' });
ok('reshoot gate', g.validateDraft(reshoot).reshoot === true);

// confirmText
const ct = g.confirmText(goodDraft);
ok('confirm has title', ct.includes('Linen Wrap Dress'));
ok('confirm has YES', /Reply YES/i.test(ct));
ok('confirm verbatim fiber', ct.includes('100% Linen'));

console.log(`\nAll ${pass} assertions passed.`);
