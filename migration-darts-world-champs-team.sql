-- World Darts Championship: Pick-a-Team format (2 Dec 2026). Additive only.
--
-- Rounds 1-4 (128 down to the last 8): each entry picks a team of 8 before the
-- tournament starts - one player from each of the 8 draw sections of 16 (Round 1
-- matches 1-8 = Section 1, 9-16 = Section 2 ...), so no two of their players can
-- meet before the quarter-finals. 4 seeds (one each from seeds 1-8, 9-16, 17-24,
-- 25-32) + 4 unseeded, one unseeded player as captain (double points).
-- Team points per win: Round 1 = 2, Round 2 = 3, Round 3 = 4, Round 4 (Last 16) = 6.
-- Quarter-finals, semi-finals and Final: winner + exact score picks as before
-- (darts.predictions, rounds 5-7).

-- The team: {"players": [8 player ids], "captain": player id}
alter table darts.tournament_entries add column if not exists fantasy_team jsonb;

-- Team points for one entry, worked out from the results so far.
create or replace function darts.wc_team_points(p_entry uuid)
returns int
language sql
stable
set search_path = darts, public
as $$
  select coalesce(sum(
           case m.round when 1 then 2 when 2 then 3 when 3 then 4 when 4 then 6 else 0 end
         * case when m.winner_id::text = e.fantasy_team ->> 'captain' then 2 else 1 end), 0)::int
    from darts.tournament_entries e
    join darts.matches m on m.tournament_id = e.tournament_id and m.round between 1 and 4 and m.status = 'finished'
   where e.id = p_entry
     and e.fantasy_team ? 'players'
     and m.winner_id::text in (select jsonb_array_elements_text(e.fantasy_team -> 'players'));
$$;

-- Results: totals are now picks + team points.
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
                      + darts.wc_team_points(e.id)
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

revoke all on function darts.wc_team_points(uuid) from public, anon, authenticated;
grant execute on function darts.wc_team_points(uuid) to service_role;

-- 2 Dec 2026: gold / silver / bronze. A team is 2 gold (seeds 1-16), 2 silver
-- (seeds 17-32) and 4 bronze (unseeded), one per group of 16. Any player can be
-- captain: gold +1 per win, silver +2 per win, bronze double points.
create or replace function darts.wc_team_points(p_entry uuid)
returns int
language sql
stable
set search_path = darts, public
as $$
  select coalesce(sum(
           (case m.round when 1 then 2 when 2 then 3 when 3 then 4 when 4 then 6 else 0 end)
         + case when m.winner_id::text = e.fantasy_team ->> 'captain'
                then case when p.seed between 1 and 16 then 1
                          when p.seed between 17 and 32 then 2
                          else (case m.round when 1 then 2 when 2 then 3 when 3 then 4 when 4 then 6 else 0 end) end
                else 0 end), 0)::int
    from darts.tournament_entries e
    join darts.matches m on m.tournament_id = e.tournament_id and m.round between 1 and 4 and m.status = 'finished'
    join darts.players p on p.id = m.winner_id
   where e.id = p_entry
     and e.fantasy_team ? 'players'
     and m.winner_id::text in (select jsonb_array_elements_text(e.fantasy_team -> 'players'));
$$;
