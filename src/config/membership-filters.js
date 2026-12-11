export const membershipCapture = Object.freeze({
  default: 'default',
  paused: 'paused',
  scenario: 'scenario',
});

export const membershipFilters = Object.freeze({
  kind: Object.freeze(['', 'group', 'channel']),
  capture: Object.freeze(['', ...Object.values(membershipCapture)]),
});
