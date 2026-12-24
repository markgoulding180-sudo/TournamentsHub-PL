-- Last Man Standing: restart when there's no clear winner. Applied 24 Dec 2026. Additive only.
-- If everyone still in loses (or draws) in the same gameweek, or everyone goes out, nobody wins:
-- the tournament finishes with no prize and a restart opens for the next gameweek
-- (restartLmsTournament in api/tournaments.js). Players from the old one rejoin at rejoin_fee,
-- new players pay entry_fee, and the old pot carries over (carry_pot).
alter table lms.tournaments add column if not exists restart_of uuid references lms.tournaments(id);
alter table lms.tournaments add column if not exists rejoin_fee integer;
alter table lms.tournaments add column if not exists carry_pot integer not null default 0;
