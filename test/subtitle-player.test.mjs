import test from 'node:test';
import assert from 'node:assert/strict';
import {subtitleSettings,cueIndex,captionsAt,captionLines} from '../src/ui/media/subtitle-player.mjs';

test('subtitle timing handles delay, advance, overlap, exact end boundaries and seeking backward',()=>{
  const cues=cueIndex([{startTime:1,endTime:10,text:'long'},{startTime:2,endTime:3,text:'short'},{startTime:4,endTime:5,text:'next'}]);
  const settings=subtitleSettings();
  assert.deepEqual(captionsAt(cues,2.5,settings),['long','short']);
  assert.deepEqual(captionsAt(cues,4,settings),['long','next']);
  assert.deepEqual(captionsAt(cues,10,settings),[]);
  assert.deepEqual(captionsAt(cues,1.25,{...settings,offsetSeconds:.5}),[]);
  assert.deepEqual(captionsAt(cues,.75,{...settings,offsetSeconds:-.5}),['long']);
  assert.deepEqual(captionsAt(cues,2.5,settings),['long','short']);
});
test('language controls filter existing lines without inventing translation, including continuation lines',()=>{
  assert.deepEqual(captionLines('원문\r\n발음\r\n번역\r\n이어지는 번역',[true,false,true]),['원문','번역','이어지는 번역']);
  assert.deepEqual(captionLines('one\ntwo\nthree\nfour',[false,false,false]),[]);
  assert.deepEqual(captionLines('single original',[true,false,false]),['single original']);
});
test('preferences have safe defaults and bounded half-second adjustments',()=>{
  assert.deepEqual(subtitleSettings({fontSize:100,backgroundOpacity:-1,offsetSeconds:.6,position:'bad',lines:[false]}),{fontSize:48,backgroundOpacity:0,offsetSeconds:.5,position:'bottom',lines:[false,true,true]});
  assert.equal(subtitleSettings({offsetSeconds:Infinity}).offsetSeconds,0);
  assert.equal(subtitleSettings({offsetSeconds:-999}).offsetSeconds,-600);
});
