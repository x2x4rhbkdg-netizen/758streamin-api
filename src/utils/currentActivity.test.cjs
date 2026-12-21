const test = require('node:test');
const assert = require('node:assert/strict');
const { activitySection, visibleActivity } = require('./currentActivity.cjs');

test('all public sections are identified while keeping legacy channel events', () => {
  for (const [type, section] of [['live','live'], ['stream','live'], ['radio','radio'], ['vod','movies'], ['series','series'], ['anime','anime'], ['music','music'], ['sports','sports']]) {
    const row = { content_id: '42', content_type: type, event_type: 'play' };
    assert.equal(activitySection(row), section);
    assert.equal(visibleActivity(row), true);
  }
  assert.equal(activitySection({ content_id: 'anime:series:42', content_type: 'series' }), 'anime');
  assert.equal(activitySection({ content_type: 'live', meta_json: '{"section":"radio"}' }), 'radio');
});

test('Adult flags override public section claims; stop and privacy markers never display', () => {
  for (const extra of [{ content_type: 'adult' }, { meta: { section: 'adult' } }, { meta_json: '{"is_adult":true}' }, { content_id: 'adult:42' }]) {
    const row = { content_type: 'vod', content_id: '42', event_type: 'play', ...extra };
    assert.equal(activitySection(row), null);
    assert.equal(visibleActivity(row), false);
  }
  for (const event_type of ['pause', 'stop', 'ended', 'activity_clear']) {
    assert.equal(visibleActivity({ content_type: 'live', content_id: '42', event_type }), false);
  }
  assert.equal(activitySection({ content_type: 'unknown', meta_json: 'invalid' }), null);
});
