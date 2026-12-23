-- The live Radar starts empty. Migration 003's starter cards had made-up sample scores, and its
-- signals pointed at those cards: they now live only in the app's walkthrough ("Understand this
-- module", on sample data). This removes exactly those rows and nothing a person made:
--  - cards: only the 20 starter ids, created by no one (created_by IS NULL) and still samples
--    (a card a person has scored is kept). Their runs and history go with them (ON DELETE CASCADE).
--  - signals: only the 12 starter ids, added by no one.

DELETE FROM radar_signals
WHERE created_by IS NULL AND id IN (
  'pw-deal',
  'teamlease-exit',
  'pwdu',
  'upgrad',
  'orbit',
  'vbsa',
  'gcc-gap',
  'sidh-rfp',
  'aedp-odisha',
  'pmis',
  'wi-degrees',
  'ugc-online-list'
);

DELETE FROM radar_ideas
WHERE created_by IS NULL AND sample AND id IN (
  'never-sleeps',
  'apply-followup',
  'employer-desk',
  'content-qa',
  'hindi-disha',
  'programs-from-chat',
  'notify-intakes',
  'pw-plan-b',
  'uni-doc-check',
  'inside-scout',
  'pwdu-kit',
  'aedp-kit',
  'employer-academies',
  'internship-degree',
  'tender-desk',
  'cv-overlap',
  'upgrad-scale',
  'new-wi-degrees',
  'ai-counsellors',
  'rules-change'
);
