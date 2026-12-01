-- World Darts Championship format (bracket_type = 'world_champs'). Applied 1 Dec 2026.
-- Additive only - Grand Slam and older darts tournaments are unaffected.
--
-- 128 players, 7 rounds (64/32/16/8/4/2/1 matches) in fixed bracket order.
-- Rounds 1-3 are played inside 16 "groups" of 8 (Round 1 matches 1-4 = Group A,
-- 5-8 = B ...); the group winner reaches the Last 16. Picks (darts.predictions):
-- Rounds 1-3 one match per group, Last 16 onwards every match. Each match locks
-- at matches.lock_at if set, otherwise at tournaments.round_closes_at[round].

-- Optional per-match pick lock (e.g. Last 16 matches in different sessions).
alter table darts.matches add column if not exists lock_at timestamptz;

-- Rounds go up to 7 here (was 1-5).
alter table darts.matches drop constraint matches_round_check;
alter table darts.matches add constraint matches_round_check check (round >= 1 and round <= 7);
alter table darts.predictions drop constraint predictions_round_check;
alter table darts.predictions add constraint predictions_round_check check (round >= 1 and round <= 7);

-- Enter (or correct) a World Championship result: scores every pick for the
-- match, recalculates every entry's total, puts the winner into the next round,
-- and after the Final marks the tournament finished and awards the pot to the
-- top score (ties split). Safe to run again - nothing is double-counted.
create or replace function darts.wc_set_result(p_tournament uuid, p_round int, p_match int, p_winner uuid, p_score text)
returns jsonb
language plpgsql
security definer
set search_path = darts, public
as $$
declare
  t darts.tournaments;
  m darts.matches;
  first_to int;
  win_pts int;
  exact_pts int;
  nxt int;
  scored int;
  top_pts int;
  winners int;
  entries int;
begin
  select * into t from darts.tournaments where id = p_tournament;
  if t.id is null or t.bracket_type is distinct from 'world_champs' then
    raise exception 'Not a World Championship tournament';
  end if;
  select * into m from darts.matches where tournament_id = p_tournament and round = p_round and match_number = p_match;
  if m.id is null then raise exception 'Round % match % not found', p_round, p_match; end if;
  if m.player1_id is null or m.player2_id is null then raise exception 'Both players are not known yet for round % match %', p_round, p_match; end if;
  if p_winner is distinct from m.player1_id and p_winner is distinct from m.player2_id then
    raise exception 'The winner must be one of the two players in round % match %', p_round, p_match;
  end if;

  first_to := (t.round_formats ->> p_round::text)::int;
  if p_score is null or p_score !~ '^[0-9]+-[0-9]+$'
     or split_part(p_score, '-', 1)::int <> first_to
     or split_part(p_score, '-', 2)::int >= first_to then
    raise exception 'Score must be %-0 to %-%', first_to, first_to, first_to - 1;
  end if;

  nxt := (p_match + 1) / 2;
  -- A correction that changes the winner can't undo a later round already in play.
  if p_round < 7 and m.winner_id is not null and m.winner_id <> p_winner then
    if exists (select 1 from darts.matches where tournament_id = p_tournament and round = p_round + 1 and match_number = nxt and status = 'finished')
       or exists (select 1 from darts.predictions p join darts.tournament_entries e on e.id = p.entry_id
                  where e.tournament_id = p_tournament and p.round = p_round + 1 and p.match_number = nxt) then
      raise exception 'Can''t change this winner - the next round match already has picks or a result';
    end if;
  end if;

  update darts.matches set winner_id = p_winner, winning_score = p_score, status = 'finished' where id = m.id;

  win_pts := case when p_round <= 3 then 2 when p_round = 4 then 3 when p_round = 5 then 5 when p_round = 6 then 8 else 13 end;
  exact_pts := case when p_round <= 4 then 3 else win_pts end;

  update darts.predictions p
     set points_earned = case when p.predicted_winner_id = p_winner
                              then win_pts + case when p.predicted_score = p_score then exact_pts else 0 end
                              else 0 end
    from darts.tournament_entries e
   where e.id = p.entry_id and e.tournament_id = p_tournament and p.round = p_round and p.match_number = p_match;
  get diagnostics scored = row_count;

  update darts.tournament_entries e
     set entry_points = coalesce((select sum(p.points_earned) from darts.predictions p where p.entry_id = e.id), 0)
   where e.tournament_id = p_tournament;

  if p_round < 7 then
    if p_match % 2 = 1 then
      update darts.matches set player1_id = p_winner where tournament_id = p_tournament and round = p_round + 1 and match_number = nxt;
    else
      update darts.matches set player2_id = p_winner where tournament_id = p_tournament and round = p_round + 1 and match_number = nxt;
    end if;
  else
    update darts.tournaments set status = 'finished' where id = p_tournament;
    select max(entry_points), count(*) into top_pts, entries from darts.tournament_entries where tournament_id = p_tournament;
    select count(*) into winners from darts.tournament_entries where tournament_id = p_tournament and entry_points = top_pts;
    update darts.tournament_entries
       set prize_awarded = case when entry_points = top_pts and winners > 0 then (t.entry_fee * entries) / winners else null end
     where tournament_id = p_tournament;
  end if;

  return jsonb_build_object('scored', scored, 'next_match', case when p_round < 7 then nxt end);
end;
$$;

revoke all on function darts.wc_set_result(uuid, int, int, uuid, text) from public, anon, authenticated;
grant execute on function darts.wc_set_result(uuid, int, int, uuid, text) to service_role;
