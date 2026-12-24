// Vercel Function: Tournaments (List & Join)
// GET /api/tournaments - List all tournaments
// POST /api/tournaments - Join a tournament

const { createClient } = require('@supabase/supabase-js');

// Which Supabase schema a tournament's data lives in, based on its type.
// 'predictions' is the default so existing callers that don't send this
// keep working unchanged.
function resolveSchema(tournament_type) {
  if (tournament_type === 'fantasy') return 'fantasy';
  if (tournament_type === 'lms') return 'lms';
  if (tournament_type === 'stockmarket') return 'stockmarket';
  if (tournament_type === 'darts') return 'darts';
  if (tournament_type === 'champions_league') return 'champions_league';
  return 'predictions';
}

// Every table each tournament type actually uses — pulled directly from
// every place in the codebase that touches these schemas, not guessed.
// Shared by the data-count inspector (GET) and the delete action (POST),
// so they can never drift out of sync with each other.
const TOURNAMENT_SCHEMA_TABLES = {
  predictions: ['gameweek_summary', 'prediction_history', 'predictions', 'tournament_entries', 'tournaments'],
  lms: ['picks', 'tournament_entries', 'tournaments'],
  fantasy: ['entry_gameweek_history', 'tournament_entries', 'tournaments'],
  stockmarket: ['audit_log', 'config', 'matchups', 'player_gw_history', 'player_market', 'tournament_entries', 'tournament_stages', 'tournaments', 'transactions']
};

// Almost every table uses 'id' as its primary key — these are the
// exceptions, confirmed against the real database schema rather than
// assumed.
const TOURNAMENT_TABLE_PK_OVERRIDES = {
  'stockmarket.config': 'tournament_id'
};

module.exports = async (req, res) => {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  // Every response here needs to reflect current data — leaderboards,
  // live values, lock states. No caching header was ever set, so browsers
  // and Vercel's edge fell back to their own default heuristics, which
  // could serve a stale response (confirmed: a full data wipe still
  // showed the old leaderboard until a hard refresh forced a real fetch).
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Vercel serverless functions get reused across requests ("warm
  // starts") for performance — confirmed via logs that this let a stale
  // response for an identical query get served on a later request within
  // the same warm instance (LMS's finished-match count stuck at 3 long
  // after all 10 were genuinely finished in the database, causing
  // eliminations to be computed from outdated data). Forcing every
  // Supabase REST call through a fetch that explicitly disables caching
  // closes this off at the source, for every client and every query.
  const noCacheFetch = (url, options = {}) => fetch(url, { ...options, cache: 'no-store' });

  // Create clients - admin client for auth verification, regular for data
  const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_KEY,
    { global: { fetch: noCacheFetch } }
  );
  
  const supabaseAdmin = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SECRET,
    { global: { fetch: noCacheFetch } }
  );

  // Master project: players — used for Fantasy Manager squad validation/scoring
  const masterDb = createClient(
    process.env.MASTER_SUPABASE_URL,
    process.env.MASTER_SUPABASE_SERVICE_KEY,
    { global: { fetch: noCacheFetch } }
  );

  // GET - List tournaments
  if (req.method === 'GET') {
    try {
      const params = new URLSearchParams(req.query);

      // ---- Bet Challenges: upcoming Premier League matches + squads for verified bets ----
      if (params.get('challenge_fixtures')) {
        const nowIso = new Date().toISOString();
        const { data: up } = await masterDb.from('matches').select('id, gameweek, home_team, away_team, kickoff_time, status')
          .eq('status', 'upcoming').gt('kickoff_time', nowIso).order('kickoff_time', { ascending: true }).limit(40);
        const gws = [...new Set((up || []).map(m => m.gameweek))].sort((a, b) => a - b).slice(0, 2);
        const fixtures = (up || []).filter(m => gws.includes(m.gameweek));
        const [{ data: teams }, { data: gwAll }] = await Promise.all([
          masterDb.from('teams').select('id, name, short_name'),
          gws.length ? masterDb.from('matches').select('gameweek, home_team, away_team').in('gameweek', gws) : Promise.resolve({ data: [] })
        ]);
        const teamIdByName = {}; (teams || []).forEach(t => { teamIdByName[t.name] = t.id; });
        const playsByGw = {};
        (gwAll || []).forEach(m => { [m.home_team, m.away_team].forEach(t => { const k = m.gameweek + ':' + t; playsByGw[k] = (playsByGw[k] || 0) + 1; }); });
        const teamIds = [...new Set(fixtures.flatMap(m => [teamIdByName[m.home_team], teamIdByName[m.away_team]]).filter(Boolean))];
        const { data: pls } = teamIds.length
          ? await masterDb.from('players').select('id, web_name, team, element_type, status').in('team', teamIds).neq('status', 'u')
          : { data: [] };
        res.setHeader('Cache-Control', 'public, max-age=60');
        return res.status(200).json({
          fixtures: fixtures.map(m => ({ id: m.id, gw: m.gameweek, home: m.home_team, away: m.away_team, kickoff: m.kickoff_time,
            home_id: teamIdByName[m.home_team] || null, away_id: teamIdByName[m.away_team] || null,
            home_twice: (playsByGw[m.gameweek + ':' + m.home_team] || 0) > 1, away_twice: (playsByGw[m.gameweek + ':' + m.away_team] || 0) > 1 })),
          players: (pls || []).map(p => ({ id: p.id, name: p.web_name, team: p.team, pos: p.element_type, st: p.status })),
          goal_lines: VBET_GOAL_LINES, save_lines: VBET_SAVE_LINES, max_legs: VBET_MAX_LEGS
        });
      }

      // ---- Bet Challenges (e.g. "£10 to £500") ----
      // Anyone can look; being logged in adds "following" / "mine".
      if (params.get('challenges') || params.get('challenge')) {
        // verified bets settle themselves from the real results before anything is shown
        try { await settleVerifiedBets(supabaseAdmin, masterDb, params.get('challenge') ? [params.get('challenge')] : null); }
        catch (e) { console.error('verified bets: settle failed', e); }
        let me = null;
        try {
          const h = req.headers.authorization;
          if (h) { const { data } = await supabaseAdmin.auth.getUser(h.replace('Bearer ', '')); me = (data && data.user) || null; }
        } catch (e) { me = null; }
        let meAdmin = false;
        if (me) { const { data: mu } = await supabaseAdmin.from('users').select('is_admin').eq('id', me.id).maybeSingle(); meAdmin = !!(mu && mu.is_admin); }

        // ---- one challenge, with every bet ----
        if (params.get('challenge')) {
          const id = params.get('challenge');
          const { data: ch } = await supabaseAdmin.from('bet_challenges').select('*').eq('id', id).maybeSingle();
          if (!ch) return res.status(404).json({ error: 'Challenge not found' });
          const [{ data: bets }, { data: owner }, { count: followers }] = await Promise.all([
            supabaseAdmin.from('bet_challenge_bets').select('*').eq('challenge_id', id).order('step', { ascending: true }),
            supabaseAdmin.from('users').select('id, username, display_name, avatar_url, avatar_type').eq('id', ch.user_id).maybeSingle(),
            supabaseAdmin.from('bet_challenge_follows').select('user_id', { count: 'exact', head: true }).eq('challenge_id', id)
          ]);
          let following = false;
          if (me) {
            const { data: f } = await supabaseAdmin.from('bet_challenge_follows').select('user_id').eq('challenge_id', id).eq('user_id', me.id).maybeSingle();
            following = !!f;
            // opening it counts as having seen the latest bet (clears the notification)
            if (f) await supabaseAdmin.from('bet_challenge_follows').update({ last_seen_at: new Date().toISOString() }).eq('challenge_id', id).eq('user_id', me.id);
          }
          return res.status(200).json({
            challenge: { ...ch, owner: { name: pickDisplayName(owner || {}), avatar: pickAvatarUrl(owner) }, followers: followers || 0, following,
              is_owner: !!(me && me.id === ch.user_id), can_manage: !!(me && (me.id === ch.user_id || meAdmin)) },
            bets: bets || [], is_admin: meAdmin, logged_in: !!me
          });
        }

        // ---- the list: all / following / mine ----
        const view = params.get('challenges');
        let rows = [];
        if (view === 'mine') {
          if (!me) return res.status(401).json({ error: 'Log in to see your challenges' });
          ({ data: rows } = await supabaseAdmin.from('bet_challenges').select('*').eq('user_id', me.id).order('updated_at', { ascending: false }).limit(50));
        } else if (view === 'following') {
          if (!me) return res.status(401).json({ error: 'Log in to see who you follow' });
          const { data: fl } = await supabaseAdmin.from('bet_challenge_follows').select('challenge_id').eq('user_id', me.id);
          const ids = (fl || []).map(f => f.challenge_id);
          if (ids.length) ({ data: rows } = await supabaseAdmin.from('bet_challenges').select('*').in('id', ids).order('updated_at', { ascending: false }));
        } else {
          const [{ data: live }, { data: done }] = await Promise.all([
            supabaseAdmin.from('bet_challenges').select('*').eq('status', 'active').order('updated_at', { ascending: false }).limit(60),
            supabaseAdmin.from('bet_challenges').select('*').neq('status', 'active').order('finished_at', { ascending: false }).limit(20)
          ]);
          rows = [...(live || []), ...(done || [])];
        }
        rows = rows || [];
        const ids = rows.map(r => r.id);
        const ownerIds = [...new Set(rows.map(r => r.user_id))];
        const [{ data: allBets }, { data: owners }, { data: follows }] = ids.length ? await Promise.all([
          supabaseAdmin.from('bet_challenge_bets').select('id, challenge_id, step, status, stake, odds_text, odds_decimal, selection, image_url, potential_return, created_at, verified, selections_count, selection_results').in('challenge_id', ids),
          usersByIds(supabaseAdmin, ownerIds, 'id, username, display_name, avatar_url, avatar_type'),
          supabaseAdmin.from('bet_challenge_follows').select('challenge_id, user_id').in('challenge_id', ids)
        ]) : [{ data: [] }, { data: [] }, { data: [] }];
        const ownerById = {}; (owners || []).forEach(o => { ownerById[o.id] = o; });
        const list = rows.map(r => {
          const b = (allBets || []).filter(x => x.challenge_id === r.id).sort((x, y) => x.step - y.step);
          const latest = b[b.length - 1] || null;
          const f = (follows || []).filter(x => x.challenge_id === r.id);
          return {
            id: r.id, title: r.title, start_amount: r.start_amount, target_amount: r.target_amount, current_amount: r.current_amount,
            status: r.status, created_at: r.created_at, updated_at: r.updated_at, finished_at: r.finished_at,
            owner: { name: pickDisplayName(ownerById[r.user_id] || {}), avatar: pickAvatarUrl(ownerById[r.user_id]) },
            bets: b.length, wins: b.filter(x => x.status === 'won').length,
            latest_bet: latest ? { id: latest.id, step: latest.step, status: latest.status, stake: latest.stake, odds_text: latest.odds_text, selection: latest.selection, image_url: latest.image_url, potential_return: latest.potential_return, created_at: latest.created_at, verified: !!latest.verified,
              selections_count: latest.selections_count || 1, selection_results: latest.selection_results || null } : null,
            followers: f.length, following: !!(me && f.some(x => x.user_id === me.id)), is_owner: !!(me && me.id === r.user_id)
          };
        });
        return res.status(200).json({ challenges: list, logged_in: !!me, is_admin: meAdmin });
      }

      // ---- News feed (Sky Sports football headlines) ----
      // Public, read-only. The feed is fetched from Sky at most once every
      // 30 minutes and saved, so 1 visitor or 1,000 makes no difference.
      // Only headline, short summary, picture, time and link are kept -
      // every story opens on Sky's own site.
      if (params.get('news') === 'sky') {
        // Premier League only: Sky's football feeds are read and every
        // story is kept only if it's a football story that names a current
        // Premier League club (or the Premier League itself). Women's
        // football and other sports are left out.
        const SOURCE = 'skysports_pl2';
        const FEEDS = ['https://www.skysports.com/rss/11661', 'https://www.skysports.com/rss/11095', 'https://www.skysports.com/rss/12040'];
        const MAX_AGE_MS = 30 * 60 * 1000;
        res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=1200');
        const { data: cached } = await supabaseAdmin.from('news_cache').select('*').eq('source', SOURCE).maybeSingle();
        if (cached && Date.now() - new Date(cached.fetched_at).getTime() < MAX_AGE_MS && (cached.items || []).length) {
          return res.status(200).json({ source: 'Sky Sports', items: cached.items, fetched_at: cached.fetched_at });
        }
        const decode = (t) => String(t || '')
          .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
          .replace(/<[^>]*>/g, '')
          .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(parseInt(n, 10)))
          .replace(/\s+/g, ' ').trim();
        const tag = (xml, name) => { const m = xml.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i')); return m ? m[1] : ''; };
        const okUrl = (u) => /^https?:\/\/[^\s"'<>()]+$/i.test(u || '') ? u.replace(/^http:/i, 'https:') : null;

        // Current Premier League clubs, straight from our own teams table,
        // plus the other names papers use for them.
        const ALIASES = {
          'Man Utd': ['Manchester United', 'Man United', 'Man Utd'], 'Man City': ['Manchester City', 'Man City'],
          'Spurs': ['Tottenham', 'Spurs'], "Nott'm Forest": ['Nottingham Forest', "Nott'm Forest", 'Forest'],
          'Wolves': ['Wolverhampton', 'Wolves'], 'Newcastle': ['Newcastle'], 'Brighton': ['Brighton'],
          'West Ham': ['West Ham'], 'Aston Villa': ['Aston Villa', 'Villa'], 'Crystal Palace': ['Crystal Palace', 'Palace'],
          'Coventry City': ['Coventry'], 'Hull City': ['Hull City', 'Hull'], 'Ipswich Town': ['Ipswich'], 'Leeds': ['Leeds']
        };
        const { data: plTeams } = await masterDb.from('teams').select('name');
        const names = new Set(['Premier League']);
        (plTeams || []).forEach(t => { names.add(t.name); (ALIASES[t.name] || []).forEach(a => names.add(a)); });
        const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const clubRe = new RegExp('\\b(' + [...names].map(esc).join('|') + ')\\b', 'i');
        const notPL = /\b(women|women's|wsl|lionesses|u21|under-21)\b/i;
        const isPL = (i) => /\/football\//i.test(i.link) && clubRe.test(i.title + ' ' + i.summary) && !notPL.test(i.title + ' ' + i.summary);

        const seen = new Set(); let items = [], used = [];
        for (const url of FEEDS) {
          try {
            const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 6000);
            const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (GB Tournaments news reader)' }, signal: ctrl.signal });
            clearTimeout(timer);
            if (!r.ok) continue;
            const xml = await r.text();
            const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
            let added = 0;
            blocks.forEach(b => {
              const img = (b.match(/<media:content[^>]*url="([^"]+)"/i) || b.match(/<media:thumbnail[^>]*url="([^"]+)"/i) || b.match(/<enclosure[^>]*url="([^"]+)"/i) || [])[1];
              const pub = decode(tag(b, 'pubDate'));
              const d = pub ? new Date(pub.replace(/\sBST$/i, ' +0100')) : null;
              const it = {
                title: decode(tag(b, 'title')).slice(0, 220),
                summary: decode(tag(b, 'description')).slice(0, 300),
                link: okUrl(decode(tag(b, 'link'))),
                image: okUrl(img ? img.replace(/&amp;/g, '&') : null),
                published_at: d && !isNaN(d) ? d.toISOString() : null
              };
              if (!it.title || !it.link || !isPL(it)) return;
              // The same story appears in several Sky feeds with a different
              // feed number in its link (/news/11661/13591771/... and
              // /news/11095/13591771/...), so match on the story's own number
              // and on its headline.
              const idm = it.link.match(/\/\d{4,6}\/(\d{6,})\//);
              const keys = [idm ? 'id:' + idm[1] : null, 't:' + it.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()].filter(Boolean);
              if (keys.some(k => seen.has(k))) return;
              keys.forEach(k => seen.add(k)); items.push(it); added++;
            });
            if (added) used.push(url);
          } catch (e) { console.error('[news] feed failed', url, e.message); }
        }
        items.sort((x, y) => (y.published_at || '').localeCompare(x.published_at || ''));
        items = items.slice(0, 20);
        if (items.length) {
          await supabaseAdmin.from('news_cache').upsert({ source: SOURCE, items, fetched_at: new Date().toISOString(), feed_url: used.join(' ') }, { onConflict: 'source' });
          return res.status(200).json({ source: 'Sky Sports', items, fetched_at: new Date().toISOString() });
        }
        // Sky unreachable (or nothing PL right now): show the last saved headlines if we have any
        return res.status(200).json({ source: 'Sky Sports', items: (cached && cached.items) || [], fetched_at: cached ? cached.fetched_at : null, stale: true });
      }

      const status = params.get('status'); // live, upcoming, closed, finished
      const gameweek = params.get('gameweek');
      const tournamentId = params.get('tournament_id');
      const leaderboard = params.get('leaderboard'); // if set, return leaderboard
      const myEntries = params.get('my_entries'); // if set, return user's entered tournaments

      // Which schema to query: 'predictions' (Score Predictions, default —
      // existing callers that don't send this keep working unchanged),
      // 'fantasy' (Fantasy Manager), or 'lms' (Last Man Standing).
      const schemaName = resolveSchema(params.get('tournament_type'));
      
      // Return user's tournament entries
      if (myEntries) {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
          return res.status(401).json({ error: 'Authentication required' });
        }

        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);

        if (authError || !user) {
          return res.status(401).json({ error: 'Invalid token' });
        }

        // Get tournaments the user has entered
        const { data: entries, error: entriesError } = await supabaseAdmin
          .schema(schemaName).from('tournament_entries')
          .select('tournament_id')
          .eq('user_id', user.id);

        if (entriesError) {
          return res.status(500).json({ error: 'Failed to fetch entries', details: entriesError.message });
        }

        // Get full tournament details for entered tournaments
        const tournamentIds = entries.map(e => e.tournament_id);
        
        if (tournamentIds.length === 0) {
          return res.status(200).json({ tournaments: [] });
        }

        const { data: tournaments, error: tournamentsError } = await supabase
          .schema(schemaName).from('tournaments')
          .select('*')
          .in('id', tournamentIds);

        if (tournamentsError) {
          return res.status(500).json({ error: 'Failed to fetch tournaments', details: tournamentsError.message });
        }

        return res.status(200).json({ tournaments: tournaments || [] });
      }

      // Return the current user's own entry for one tournament (used by
      // the Fantasy Manager page to know if a squad has already been saved)
      // Return Fantasy Manager's current squad-lock status (public, no auth
      // needed — just tells the page whether editing is currently allowed)
      const lockStatus = params.get('lock_status');
      if (lockStatus === 'true') {
        const lock = await getFantasyLockStatus(masterDb);
        return res.status(200).json(lock);
      }

      // Last Man Standing's lock status (public, no auth needed) — also
      // triggers elimination processing once a gameweek's matches all finish.
      const lmsLockStatus = params.get('lms_lock_status');
      if (lmsLockStatus === 'true' && tournamentId) {
        const lock = await getLmsLockStatus(masterDb, supabaseAdmin, tournamentId);
        return res.status(200).json(lock);
      }

      // Stock Market's status (public, no auth needed) — also triggers
      // market initialization (once, when the draft window closes) and
      // per-gameweek price processing (once matches finish).
      // Your current gameweek matchup: your squad, your opponent's squad,
      // and — for any of your players also owned by other entrants —
      // the best value that same real player is achieving elsewhere.
      // Full gameweek-by-gameweek history for a user's entry — every
      // player's breakdown for every processed week, plus who they
      // played and the result, for full week-by-week verification.
      // Leaderboard — every entrant in the tournament, ranked by current
      // portfolio value.
      // Public, read-only: one manager's current squad, for the public
      // league view on /stock-market-test (anyone can tap a manager in
      // the standings to see their 6). No login needed, never writes
      // anything. Same photos / match status / live-value maths as the
      // private stockmarket_matchup endpoint, just for any active entry.
      // Relegated entries aren't shown publicly.
      // Short shared cache for anonymous callers, so hundreds of
      // visitors cost roughly one computation per ~20 seconds.
      const stockmarketPublicSquad = params.get('stockmarket_public_squad');
      if (stockmarketPublicSquad === 'true' && tournamentId) {
        const entryId = params.get('entry_id');
        if (!entryId) return res.status(400).json({ error: 'entry_id is required' });
        if (!req.headers.authorization) res.setHeader('Cache-Control', 'public, s-maxage=20, stale-while-revalidate=40');

        const { data: tRow } = await supabaseAdmin
          .schema('stockmarket').from('tournaments')
          .select('id, status, entry_fee, cost_multiplier').eq('id', tournamentId).maybeSingle();
        if (!tRow) return res.status(404).json({ error: 'Tournament not found' });

        const { data: pubEntry } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries')
          .select('id, user_id, squad_players, current_value, start_value, relegated')
          .eq('id', entryId).eq('tournament_id', tournamentId).maybeSingle();
        if (!pubEntry || pubEntry.relegated) return res.status(200).json({ entry: null });

        const { data: pubUser } = await supabaseAdmin.from('users').select('username, display_name').eq('id', pubEntry.user_id).maybeSingle();
        const squad = pubEntry.squad_players || [];

        const pubIds = squad.filter(s => s && !s.empty && s.player_id).map(s => s.player_id);
        const { data: pubPhotoRows } = pubIds.length > 0
          ? await masterDb.from('players').select('id, photo, custom_photo_url, status, news, starts, rank_tier').in('id', pubIds)
          : { data: [] };
        const pubBio = {};
        (pubPhotoRows || []).forEach(p => {
          pubBio[p.id] = {
            photo: p.custom_photo_url || (p.photo ? `https://resources.premierleague.com/premierleague/photos/players/250x250/p${p.photo.replace('.jpg', '')}.png` : null),
            status: p.status || 'a', news: p.news || '', appearances: p.starts || 0, rank_tier: p.rank_tier || null
          };
        });

        const { data: pubClock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
        const pubGw = pubClock ? pubClock.current_gameweek : null;
        const { data: pubGwMatches } = pubGw
          ? await masterDb.from('matches').select('home_team, away_team, status').eq('gameweek', pubGw)
          : { data: [] };
        const pubMatchStatus = {};
        (pubGwMatches || []).forEach(m => { pubMatchStatus[m.home_team] = m.status; pubMatchStatus[m.away_team] = m.status; });

        const pubSquad = squad.map(s => (!s || s.empty) ? s : {
          ...s, ...(pubBio[s.player_id] || { photo: null, status: 'a', news: '', appearances: 0, rank_tier: null }),
          match_status: pubMatchStatus[s.team] || null
        });

        // Live values while this gameweek's matchup is still unsettled —
        // exactly the same calculation the leaderboard uses.
        let pubLive = null;
        if (tRow.status === 'live' && pubGw) {
          try {
            const { data: pubMatchup } = await supabaseAdmin
              .schema('stockmarket').from('matchups')
              .select('entry_id_1, entry_id_2, settled')
              .eq('tournament_id', tournamentId).eq('gameweek', pubGw)
              .or(`entry_id_1.eq.${pubEntry.id},entry_id_2.eq.${pubEntry.id}`)
              .maybeSingle();
            if (pubMatchup && !pubMatchup.settled) {
              const oppId = pubMatchup.entry_id_1 === pubEntry.id ? pubMatchup.entry_id_2 : pubMatchup.entry_id_1;
              const { data: oppRow } = oppId
                ? await supabaseAdmin.schema('stockmarket').from('tournament_entries').select('squad_players').eq('id', oppId).maybeSingle()
                : { data: null };
              const oppSquad = (oppRow && oppRow.squad_players) || [];
              const statIds = [...new Set([...pubIds, ...oppSquad.filter(s => s && !s.empty).map(s => s.player_id)])];
              const startedTeams = new Set();
              (pubGwMatches || []).forEach(m => { if (m.status === 'live' || m.status === 'finished') { startedTeams.add(m.home_team); startedTeams.add(m.away_team); } });
              const { data: pubStatRows } = statIds.length > 0
                ? await masterDb.from('player_gameweek_stats').select('*').eq('gameweek', pubGw).in('player_id', statIds)
                : { data: [] };
              const pubStats = {};
              (pubStatRows || []).forEach(s => { if (startedTeams.has(s.team)) pubStats[s.player_id] = s; });
              const pubConceded = await getTeamGoalsConcededMap(masterDb, pubGw);
              const mult = tRow.cost_multiplier || 1;
              const prov = oppRow
                ? computeUnifiedSettlement(squad, oppSquad, pubStats, pubConceded, mult).provA
                : prepSquadForSettlement(squad, pubStats, pubConceded, mult);
              pubLive = prov.map(p => ({
                player_id: p.player_id, liveValue: p.liveValue,
                received: p.received || 0, paid: p.paid || 0,
                ownEventNet: (p.ownEventReceived || 0) - (p.ownEventPaid || 0),
                liveStats: p.gwStats
              }));
            }
          } catch (pubLiveErr) {
            console.error('stockmarket_public_squad live calc failed:', pubLiveErr);
          }
        }

        return res.status(200).json({
          entry: { id: pubEntry.id, name: pickDisplayName(pubUser), current_value: pubEntry.current_value, start_value: pubEntry.start_value },
          squad: pubSquad,
          live: pubLive,
          gameweek: pubGw,
          drafting: tRow.status === 'upcoming',
          flat_value: Math.floor((tRow.entry_fee || 0) / 6),
          cost_multiplier: tRow.cost_multiplier || 1
        });
      }

      const stockmarketLeaderboard = params.get('stockmarket_leaderboard');
      if (stockmarketLeaderboard === 'true' && tournamentId) {
        // Anonymous callers (the public league view) share a short CDN
        // cache; logged-in requests carry Authorization and aren't cached.
        if (!req.headers.authorization) res.setHeader('Cache-Control', 'public, s-maxage=20, stale-while-revalidate=40');
        // Real gap fixed here: the query below only ever returns entries
        // with squad_locked = true, which during the drafting phase is
        // nobody at all - regardless of how many real people have
        // actually entered and drafted. Showing a value-ranked
        // leaderboard genuinely doesn't make sense yet (nobody's value
        // means anything until the market goes live), but showing zero
        // names at all isn't useful either. This returns a simple,
        // honest "who's entered so far" list instead, with no
        // value/gain columns that would otherwise misleadingly show
        // everyone at £0.00.
        const { data: tournamentForPhaseCheck } = await supabaseAdmin
          .schema('stockmarket').from('tournaments').select('status').eq('id', tournamentId).maybeSingle();

        if (tournamentForPhaseCheck && tournamentForPhaseCheck.status === 'upcoming') {
          const { data: draftingEntries } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('id, user_id, entered_at').eq('tournament_id', tournamentId);

          const draftingUserIds = (draftingEntries || []).map(e => e.user_id);
          const { data: draftingUsers } = draftingUserIds.length > 0
            ? await usersByIds(supabaseAdmin, draftingUserIds, 'id, username, display_name, avatar_type, avatar_url')
            : { data: [] };
          const draftingNameByUserId = {};
          const draftingAvatarByUserId = {};
          (draftingUsers || []).forEach(u => { draftingNameByUserId[u.id] = pickDisplayName(u); draftingAvatarByUserId[u.id] = pickAvatarUrl(u); });

          const entrants = (draftingEntries || [])
            .sort((a, b) => new Date(a.entered_at) - new Date(b.entered_at))
            .map((e, i) => ({ rank: i + 1, entry_id: e.id, player_name: draftingNameByUserId[e.user_id] || 'Player', avatar_url: draftingAvatarByUserId[e.user_id] || null }));

          return res.status(200).json({ drafting: true, entrants });
        }

        const { data: allEntries } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries')
          .select('id, user_id, squad_players, current_value, start_value, relegated, relegated_at_gameweek, value_at_relegation')
          .eq('tournament_id', tournamentId).eq('squad_locked', true);

        // current_value only gets written at final settlement (once the
        // whole gameweek finishes) — mid-gameweek it's still last week's
        // frozen number. Confirmed as a real bug: the leaderboard showed
        // everyone flat at their starting value the entire time matches
        // were actually playing, even though the individual squad page
        // was correctly live the whole time. Computing a live value per
        // entry from their own matchup — same mechanism the individual
        // page already uses — fixes this for everyone at once instead of
        // just whoever happens to be looking at their own squad.
        const { data: clockRow } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
        const currentGw = clockRow ? clockRow.current_gameweek : null;

        const liveValueByEntryId = {};
        if (currentGw) {
          const { data: gwMatchStatus } = await masterDb
            .from('matches').select('home_team, away_team, status').eq('gameweek', currentGw);
          const allFinished = gwMatchStatus && gwMatchStatus.length > 0 && gwMatchStatus.every(m => m.status === 'finished');

          if (!allFinished) {
            const { data: matchupsForGw } = await supabaseAdmin
              .schema('stockmarket').from('matchups')
              .select('entry_id_1, entry_id_2, settled')
              .eq('tournament_id', tournamentId).eq('gameweek', currentGw);

            const startedTeams = new Set();
            (gwMatchStatus || []).forEach(m => {
              if (m.status === 'live' || m.status === 'finished') { startedTeams.add(m.home_team); startedTeams.add(m.away_team); }
            });

            const allPlayerIds = [...new Set((allEntries || []).flatMap(e => (e.squad_players || []).filter(s => !s.empty).map(s => s.player_id)))];
            const { data: statRows } = allPlayerIds.length > 0
              ? await masterDb.from('player_gameweek_stats').select('*').eq('gameweek', currentGw).in('player_id', allPlayerIds)
              : { data: [] };
            const statsByPid = {};
            (statRows || []).forEach(s => { if (startedTeams.has(s.team)) statsByPid[s.player_id] = s; });

            const concededByTeam = await getTeamGoalsConcededMap(masterDb, currentGw);

            const { data: tForMult } = await supabaseAdmin
              .schema('stockmarket').from('tournaments').select('cost_multiplier').eq('id', tournamentId).maybeSingle();
            const costMultiplier = (tForMult && tForMult.cost_multiplier) || 1;

            const entryById = {};
            (allEntries || []).forEach(e => { entryById[e.id] = e; });

            for (const m of (matchupsForGw || [])) {
              if (m.settled) continue; // already final — current_value is already correct for these
              const e1 = entryById[m.entry_id_1];
              const e2 = m.entry_id_2 ? entryById[m.entry_id_2] : null;
              if (!e1) continue;
              // Real fix: prepSquadForSettlement filters out every empty
              // slot entirely, so a departed player's reserved value
              // (banked, awaiting a free replacement) was silently
              // missing from this live recalculation - confirmed live,
              // it genuinely made the leaderboard show less than the
              // real, stored total the moment someone's player left.
              // Same fix already correctly applied to the individual
              // squad page's own header, just never carried here too.
              const reservedFor = (entry) => (entry.squad_players || []).reduce((s, p) => s + (p.empty ? (p.reserved_value || 0) : 0), 0);
              try {
                if (e2) {
                  const { provA, provB } = computeUnifiedSettlement(e1.squad_players || [], e2.squad_players || [], statsByPid, concededByTeam, costMultiplier);
                  liveValueByEntryId[e1.id] = Math.round(provA.reduce((s, p) => s + p.liveValue, 0)) + reservedFor(e1);
                  liveValueByEntryId[e2.id] = Math.round(provB.reduce((s, p) => s + p.liveValue, 0)) + reservedFor(e2);
                } else {
                  // Bye — nobody to redistribute with, just their own raw live total
                  const provA = prepSquadForSettlement(e1.squad_players || [], statsByPid, concededByTeam, costMultiplier);
                  liveValueByEntryId[e1.id] = Math.round(provA.reduce((s, p) => s + p.liveValue, 0)) + reservedFor(e1);
                }
              } catch (matchupCalcErr) {
                console.error(`Leaderboard live calc failed for matchup ${m.entry_id_1}/${m.entry_id_2}:`, matchupCalcErr);
              }
            }
          }
        }

        const liveValue = (e) => liveValueByEntryId[e.id] !== undefined ? liveValueByEntryId[e.id] : (e.current_value || 0);

        const userIds = (allEntries || []).map(e => e.user_id);
        const { data: users } = userIds.length > 0
          ? await usersByIds(supabaseAdmin, userIds, 'id, username, display_name, avatar_type, avatar_url')
          : { data: [] };
        const nameByUserId = {};
        const avatarByUserId = {};
        (users || []).forEach(u => { nameByUserId[u.id] = pickDisplayName(u); avatarByUserId[u.id] = pickAvatarUrl(u); });

        // Next unapplied stage tells us how many of the currently-active
        // bottom entries are in the relegation zone right now.
        const { data: nextStage } = await supabaseAdmin
          .schema('stockmarket').from('tournament_stages')
          .select('stage_number, trigger_gameweek, relegate_count')
          .eq('tournament_id', tournamentId).eq('applied', false)
          .order('stage_number', { ascending: true }).limit(1).maybeSingle();

        // Sort by live value now, not the stale persisted column.
        const sortedEntries = [...(allEntries || [])].sort((a, b) => liveValue(b) - liveValue(a));

        // allEntries is sorted current_value descending, so the last
        // `zoneSize` entries in the active-only subset are the lowest
        // active values — exactly who'd be cut if the next stage ran now.
        // Extended the same way applyRelegationStage is: if several
        // entries are tied at the exact boundary value, all of them show
        // as "in the zone", not an arbitrary subset — otherwise this
        // preview could under-count who's genuinely at risk and disagree
        // with what actually happens when the stage fires.
        const activeIdsInOrder = sortedEntries.filter(e => !e.relegated).map(e => e.id);
        const activeSortedAsc = [...sortedEntries].filter(e => !e.relegated).sort((a, b) => liveValue(a) - liveValue(b));
        let zoneSize = nextStage ? Math.min(nextStage.relegate_count || 0, activeSortedAsc.length) : 0;
        if (zoneSize > 0 && zoneSize < activeSortedAsc.length) {
          const boundaryValue = liveValue(activeSortedAsc[zoneSize - 1]);
          while (zoneSize < activeSortedAsc.length && liveValue(activeSortedAsc[zoneSize]) === boundaryValue) {
            zoneSize++;
          }
        }
        // If the tie-extension pushed the zone to cover the entire active
        // population (everyone still exactly tied, e.g. before any real
        // gameweek events have differentiated anyone), showing "everyone's
        // at risk" isn't a meaningful warning — suppress it entirely
        // rather than tag every single row.
        const zoneIds = new Set(
          zoneSize > 0 && zoneSize < activeIdsInOrder.length
            ? activeIdsInOrder.slice(activeIdsInOrder.length - zoneSize)
            : []
        );

        // Active entries get their own clean 1..N ranking — relegated
        // players are pulled out entirely rather than interleaved, since
        // their frozen value no longer means the same thing as an active
        // player's still-moving value.
        const activeEntries = sortedEntries.filter(e => !e.relegated);
        const valueAtCut = (e) => e.value_at_relegation !== null && e.value_at_relegation !== undefined ? e.value_at_relegation : liveValue(e);
        const relegatedEntries = sortedEntries.filter(e => e.relegated)
          .sort((a, b) => (b.relegated_at_gameweek || 0) - (a.relegated_at_gameweek || 0) || valueAtCut(b) - valueAtCut(a));

        const leaderboard = activeEntries.map((e, i) => ({
          rank: i + 1,
          entry_id: e.id,
          player_name: nameByUserId[e.user_id] || 'Player',
          avatar_url: avatarByUserId[e.user_id] || null,
          current_value: liveValue(e),
          gain_loss: liveValue(e) - (e.start_value || 0),
          in_relegation_zone: zoneIds.has(e.id)
        }));

        const relegated = relegatedEntries.map(e => {
          const finalValue = valueAtCut(e);
          return {
            entry_id: e.id,
            player_name: nameByUserId[e.user_id] || 'Player',
            avatar_url: avatarByUserId[e.user_id] || null,
            current_value: finalValue,
            gain_loss: finalValue - (e.start_value || 0),
            relegated_at_gameweek: e.relegated_at_gameweek || null
          };
        });

        return res.status(200).json({
          leaderboard,
          relegated,
          next_stage: nextStage ? { stage_number: nextStage.stage_number, trigger_gameweek: nextStage.trigger_gameweek, relegate_count: nextStage.relegate_count } : null
        });
      }

      // Per-entry player stats — best/worst player, biggest single-week
      // win/loss, top scorer, all built from player_gw_history (already
      // populated at real settlement time, one row per player per
      // gameweek). Works for both active and relegated entries, since it
      // reads the entry's own history regardless of current status.
      const stockmarketPlayerStats = params.get('stockmarket_player_stats');
      if (stockmarketPlayerStats === 'true' && tournamentId) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user } } = await supabaseAdmin.auth.getUser(token);
        if (!user) return res.status(401).json({ error: 'Invalid token' });

        const { data: myEntryForStats } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries')
          .select('id').eq('tournament_id', tournamentId).eq('user_id', user.id).maybeSingle();
        if (!myEntryForStats) return res.status(200).json({ has_history: false });

        const { data: history } = await supabaseAdmin
          .schema('stockmarket').from('player_gw_history')
          .select('*').eq('entry_id', myEntryForStats.id).order('gameweek', { ascending: true });

        if (!history || history.length === 0) {
          return res.status(200).json({ has_history: false });
        }

        // Per-player totals across every gameweek they were held.
        const byPlayer = {};
        history.forEach(row => {
          if (!byPlayer[row.player_id]) {
            byPlayer[row.player_id] = { player_id: row.player_id, name: row.name, position: row.position, team: row.team, total_change: 0, total_goals: 0, weeks_held: 0 };
          }
          const p = byPlayer[row.player_id];
          p.total_change += (row.raw_change || 0);
          p.total_goals += ((row.stats && row.stats.goals) || 0);
          p.weeks_held += 1;
        });
        const players = Object.values(byPlayer);

        const bestPlayer = players.reduce((a, b) => (b.total_change > (a?.total_change ?? -Infinity) ? b : a), null);
        const worstPlayer = players.reduce((a, b) => (b.total_change < (a?.total_change ?? Infinity) ? b : a), null);
        const topScorer = players.filter(p => p.total_goals > 0).reduce((a, b) => (b.total_goals > (a?.total_goals ?? -1) ? b : a), null);

        // Single best/worst individual gameweek performance — a single
        // player, in a single week, not summed across the season.
        const biggestSingleWin = history.reduce((a, b) => ((b.raw_change || 0) > (a ? (a.raw_change || 0) : -Infinity) ? b : a), null);
        const biggestSingleLoss = history.reduce((a, b) => ((b.raw_change || 0) < (a ? (a.raw_change || 0) : Infinity) ? b : a), null);

        const totalEarned = history.reduce((s, r) => s + (r.win_bonus || 0), 0);
        const totalPaid = history.reduce((s, r) => s + (r.penalty_paid || 0), 0);

        // Real player photos, same pattern used for the squad/matchup cards.
        const statPlayerIds = [...new Set([bestPlayer, worstPlayer, topScorer, biggestSingleWin, biggestSingleLoss].filter(Boolean).map(p => p.player_id))];
        const { data: photoRows } = statPlayerIds.length > 0
          ? await masterDb.from('players').select('id, photo, custom_photo_url').in('id', statPlayerIds)
          : { data: [] };
        const photoByPid = {};
        (photoRows || []).forEach(p => {
          photoByPid[p.id] = p.custom_photo_url || (p.photo ? `https://resources.premierleague.com/premierleague/photos/players/250x250/p${p.photo.replace('.jpg', '')}.png` : null);
        });

        return res.status(200).json({
          has_history: true,
          best_player: bestPlayer ? { player_id: bestPlayer.player_id, name: bestPlayer.name, team: bestPlayer.team, photo: photoByPid[bestPlayer.player_id] || null, total_change: bestPlayer.total_change, weeks_held: bestPlayer.weeks_held } : null,
          worst_player: worstPlayer ? { player_id: worstPlayer.player_id, name: worstPlayer.name, team: worstPlayer.team, photo: photoByPid[worstPlayer.player_id] || null, total_change: worstPlayer.total_change, weeks_held: worstPlayer.weeks_held } : null,
          top_scorer: topScorer ? { player_id: topScorer.player_id, name: topScorer.name, team: topScorer.team, photo: photoByPid[topScorer.player_id] || null, total_goals: topScorer.total_goals } : null,
          biggest_single_win: biggestSingleWin ? { player_id: biggestSingleWin.player_id, name: biggestSingleWin.name, team: biggestSingleWin.team, photo: photoByPid[biggestSingleWin.player_id] || null, gameweek: biggestSingleWin.gameweek, raw_change: biggestSingleWin.raw_change } : null,
          biggest_single_loss: biggestSingleLoss ? { player_id: biggestSingleLoss.player_id, name: biggestSingleLoss.name, team: biggestSingleLoss.team, photo: photoByPid[biggestSingleLoss.player_id] || null, gameweek: biggestSingleLoss.gameweek, raw_change: biggestSingleLoss.raw_change } : null,
          total_earned: totalEarned,
          total_paid: totalPaid,
          gameweeks_covered: [...new Set(history.map(r => r.gameweek))].sort((a, b) => a - b)
        });
      }

      // Fantasy per-user, week-by-week points history — real data, built
      // from the same settlement step that locks in entry_points, not
      // reconstructed or estimated after the fact.
      const fantasyEntryHistory = params.get('fantasy_entry_history');
      if (fantasyEntryHistory === 'true') {
        const entryId = params.get('entry_id');
        if (!entryId) return res.status(400).json({ error: 'entry_id is required' });

        const { data: entry } = await supabase
          .schema('fantasy').from('tournament_entries')
          .select('id, user_id, entry_points')
          .eq('id', entryId).maybeSingle();
        if (!entry) return res.status(404).json({ error: 'Entry not found' });

        // Fetch the username separately rather than relying on PostgREST's
        // automatic FK-relationship embedding — already proven unreliable
        // for this project's custom schemas elsewhere in this file.
        let playerName = 'Player';
        const { data: userRow } = await supabase
          .from('users').select('username, display_name').eq('id', entry.user_id).maybeSingle();
        if (userRow) playerName = userRow.display_name || userRow.username || 'Player';

        const { data: history } = await supabase
          .schema('fantasy').from('entry_gameweek_history')
          .select('gameweek, points, squad_snapshot').eq('entry_id', entryId).order('gameweek', { ascending: true });

        return res.status(200).json({
          player_name: playerName,
          total_points: entry.entry_points || 0,
          history: history || []
        });
      }

      // Predictions per-user, week-by-week pick history — real data from
      // the predictions table itself, which already permanently stores
      // every pick with its match, result, and points. No separate
      // snapshot table needed here, unlike Fantasy's squad-based scoring.
      const predictionsUserHistory = params.get('predictions_user_history');
      if (predictionsUserHistory === 'true') {
        const userIdParam = params.get('user_id');
        const predTournamentId = params.get('tournament_id');
        if (!userIdParam) return res.status(400).json({ error: 'user_id is required' });

        // Confirmed real bug: RLS is enabled on predictions.predictions,
        // and this request is unauthenticated (viewing a leaderboard
        // name's public history, not your own account) — the regular
        // client would silently return zero rows for anyone other than
        // whoever's actually logged in, regardless of the user_id
        // requested. This is a legitimate public feature, so it needs
        // the admin client to genuinely bypass RLS here.
        const { data: userRow } = await supabaseAdmin
          .from('users').select('username, display_name').eq('id', userIdParam).maybeSingle();
        const playerName = userRow ? (userRow.display_name || userRow.username || 'Player') : 'Player';

        let predQuery = supabaseAdmin
          .schema('predictions').from('predictions')
          .select('gameweek, match_id, home_team, away_team, predicted_result, home_score, away_score, points_earned')
          .eq('user_id', userIdParam)
          .order('gameweek', { ascending: true });
        // Opened from a tournament's leaderboard: only that tournament's
        // gameweeks, so Predictions 2 never shows Predictions 1's picks or points.
        let historyTournament = null;
        if (predTournamentId) {
          const { data: ht } = await supabaseAdmin.schema('predictions').from('tournaments')
            .select('id, name, gameweek, end_gameweek').eq('id', predTournamentId).maybeSingle();
          if (ht) {
            historyTournament = ht;
            predQuery = predQuery.gte('gameweek', ht.gameweek || 1).lte('gameweek', ht.end_gameweek || ht.gameweek || 38);
          }
        }
        const { data: rawPreds } = await predQuery;

        // Another player's picks stay hidden until that match kicks off,
        // so nobody can copy them. Your own picks always show.
        let viewerId = null;
        try {
          const viewerToken = (req.headers.authorization || '').replace('Bearer ', '');
          if (viewerToken) { const { data: vd } = await supabaseAdmin.auth.getUser(viewerToken); viewerId = vd && vd.user ? vd.user.id : null; }
        } catch (_) {}
        let allPreds = rawPreds || [];
        if (viewerId !== userIdParam && allPreds.length) {
          const ids = [...new Set(allPreds.map(p => p.match_id))];
          const { data: kos, error: koErr } = await masterDb.from('matches').select('id, kickoff_time, status').in('id', ids);
          const started = {};
          (kos || []).forEach(m => { started[m.id] = m.status === 'live' || m.status === 'finished' || (m.kickoff_time && Date.now() >= new Date(m.kickoff_time).getTime()); });
          allPreds = koErr ? [] : allPreds.filter(p => started[p.match_id]);
        }

        // Only count genuinely scored (finished) matches for stats — an
        // unscored, still-upcoming pick shouldn't count as a real "0".
        const scoredPreds = (allPreds || []).filter(p => p.points_earned !== null && p.points_earned !== undefined);

        const byGameweek = {};
        scoredPreds.forEach(p => {
          if (!byGameweek[p.gameweek]) byGameweek[p.gameweek] = { gameweek: p.gameweek, total: 0, picks: [] };
          byGameweek[p.gameweek].total += (p.points_earned || 0);
          byGameweek[p.gameweek].picks.push(p);
        });
        // Include gameweeks with genuine picks even if none are scored
        // yet, so an upcoming gameweek's picks are still visible.
        (allPreds || []).forEach(p => {
          if (!byGameweek[p.gameweek]) byGameweek[p.gameweek] = { gameweek: p.gameweek, total: 0, picks: [] };
          if (!byGameweek[p.gameweek].picks.find(x => x.match_id === p.match_id)) {
            byGameweek[p.gameweek].picks.push(p);
          }
        });

        const gwList = Object.values(byGameweek).sort((a, b) => a.gameweek - b.gameweek);
        const scoredGwList = gwList.filter(g => g.picks.some(p => p.points_earned !== null && p.points_earned !== undefined));

        let bestGw = null, worstGw = null;
        if (scoredGwList.length > 0) {
          bestGw = scoredGwList.reduce((a, b) => (b.total > a.total ? b : a));
          worstGw = scoredGwList.reduce((a, b) => (b.total < a.total ? b : a));
        }

        // Most-picked teams — counts every team named in a prediction
        // (either side), regardless of whether that match has been
        // scored yet.
        const teamCounts = {};
        (allPreds || []).forEach(p => {
          // Only count the team actually backed, not both sides of every match.
          let backedTeam = null;
          if (p.predicted_result === 'H') backedTeam = p.home_team;
          else if (p.predicted_result === 'A') backedTeam = p.away_team;
          if (backedTeam) teamCounts[backedTeam] = (teamCounts[backedTeam] || 0) + 1;
        });
        const trendingTeams = Object.entries(teamCounts)
          .map(([team, count]) => ({ team, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 5);

        const totalPoints = scoredPreds.reduce((s, p) => s + (p.points_earned || 0), 0);

        return res.status(200).json({
          player_name: playerName,
          tournament: historyTournament,
          total_points: totalPoints,
          gameweeks: gwList,
          best_gameweek: bestGw ? { gameweek: bestGw.gameweek, points: bestGw.total } : null,
          worst_gameweek: worstGw ? { gameweek: worstGw.gameweek, points: worstGw.total } : null,
          trending_teams: trendingTeams
        });
      }


      // Final results for a FINISHED tournament — separate from the live
      // leaderboard above since it reads the locked final_value snapshot,
      // not current_value. Survivors and relegated entries both included,
      // survivors ranked by final value, relegated grouped by which stage
      // they went out in.
      const stockmarketResults = params.get('stockmarket_results');
      if (stockmarketResults === 'true' && tournamentId) {
        const { data: tourn } = await supabaseAdmin
          .schema('stockmarket').from('tournaments')
          .select('id, name, status, end_gameweek').eq('id', tournamentId).maybeSingle();
        if (!tourn) return res.status(404).json({ error: 'Tournament not found' });
        if (tourn.status !== 'finished') {
          return res.status(200).json({ finished: false });
        }

        const { data: allEntriesFinal } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries')
          .select('id, user_id, final_value, start_value, relegated, relegated_at_gameweek')
          .eq('tournament_id', tournamentId).eq('squad_locked', true);

        const userIdsFinal = (allEntriesFinal || []).map(e => e.user_id);
        const { data: usersFinal } = userIdsFinal.length > 0
          ? await usersByIds(supabaseAdmin, userIdsFinal, 'id, username, display_name, avatar_type, avatar_url')
          : { data: [] };
        const nameByUserIdFinal = {};
        const avatarByUserIdFinal = {};
        (usersFinal || []).forEach(u => { nameByUserIdFinal[u.id] = pickDisplayName(u); avatarByUserIdFinal[u.id] = pickAvatarUrl(u); });

        const survivorsFinal = (allEntriesFinal || [])
          .filter(e => !e.relegated)
          .sort((a, b) => (b.final_value || 0) - (a.final_value || 0))
          .map((e, i) => ({
            rank: i + 1,
            player_name: nameByUserIdFinal[e.user_id] || 'Player',
            avatar_url: avatarByUserIdFinal[e.user_id] || null,
            final_value: e.final_value,
            gain_loss: (e.final_value || 0) - (e.start_value || 0)
          }));

        const relegatedFinal = (allEntriesFinal || [])
          .filter(e => e.relegated)
          .sort((a, b) => (b.relegated_at_gameweek || 0) - (a.relegated_at_gameweek || 0) || (b.final_value || 0) - (a.final_value || 0))
          .map(e => ({
            player_name: nameByUserIdFinal[e.user_id] || 'Player',
            avatar_url: avatarByUserIdFinal[e.user_id] || null,
            final_value: e.final_value,
            gain_loss: (e.final_value || 0) - (e.start_value || 0),
            relegated_at_gameweek: e.relegated_at_gameweek || null
          }));

        return res.status(200).json({
          finished: true,
          tournament_name: tourn.name,
          end_gameweek: tourn.end_gameweek,
          survivors: survivorsFinal,
          relegated: relegatedFinal
        });
      }

      const stockmarketHistory = params.get('stockmarket_history');
      if (stockmarketHistory === 'true' && tournamentId) {
        const publicEntryId = params.get('entry_id');
        let myEntry = null;
        let viewedPlayerName = null;

        if (publicEntryId) {
          // Public per-player history view — clicking a name on the
          // leaderboard, no login required. Same underlying data anyone
          // can already see week-by-week via the live matchup/leaderboard
          // screens, just laid out for one specific entrant.
          const { data: viewedEntry } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('id, user_id, current_value, start_value, relegated, relegated_at_gameweek')
            .eq('id', publicEntryId).eq('tournament_id', tournamentId).maybeSingle();
          if (!viewedEntry) return res.status(200).json({ entry: null });
          myEntry = viewedEntry;
          const { data: viewedUser } = await supabaseAdmin.from('users').select('username, display_name').eq('id', viewedEntry.user_id).maybeSingle();
          viewedPlayerName = pickDisplayName(viewedUser);
        } else {
          const authHeader = req.headers.authorization;
          if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
          const token = authHeader.replace('Bearer ', '');
          const { data: { user } } = await supabaseAdmin.auth.getUser(token);
          if (!user) return res.status(401).json({ error: 'Invalid token' });

          const { data: ownEntry } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('id, current_value, start_value').eq('tournament_id', tournamentId).eq('user_id', user.id).maybeSingle();
          if (!ownEntry) return res.status(200).json({ entry: null });
          myEntry = ownEntry;
        }

        const { data: historyRows } = await supabaseAdmin
          .schema('stockmarket').from('player_gw_history')
          .select('*').eq('entry_id', myEntry.id).order('gameweek', { ascending: true });

        const { data: matchupRows } = await supabaseAdmin
          .schema('stockmarket').from('matchups')
          .select('*').eq('tournament_id', tournamentId)
          .or(`entry_id_1.eq.${myEntry.id},entry_id_2.eq.${myEntry.id}`)
          .order('gameweek', { ascending: true });

        // Resolve opponent names for every matchup
        const opponentEntryIds = [...new Set((matchupRows || [])
          .map(m => m.entry_id_1 === myEntry.id ? m.entry_id_2 : m.entry_id_1)
          .filter(Boolean))];
        let opponentNameByEntryId = {};
        if (opponentEntryIds.length > 0) {
          const { data: oppEntries } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('id, user_id').in('id', opponentEntryIds);
          const oppUserIds = (oppEntries || []).map(e => e.user_id);
          const { data: oppUsers } = oppUserIds.length > 0
            ? await usersByIds(supabaseAdmin, oppUserIds, 'id, username, display_name')
            : { data: [] };
          const nameByUserId = {};
          (oppUsers || []).forEach(u => { nameByUserId[u.id] = pickDisplayName(u); });
          (oppEntries || []).forEach(e => { opponentNameByEntryId[e.id] = nameByUserId[e.user_id] || 'Player'; });
        }

        // Group everything by gameweek for easy display
        const byGameweek = {};
        (historyRows || []).forEach(row => {
          byGameweek[row.gameweek] = byGameweek[row.gameweek] || { gameweek: row.gameweek, players: [] };
          byGameweek[row.gameweek].players.push(row);
        });
        (matchupRows || []).forEach(m => {
          byGameweek[m.gameweek] = byGameweek[m.gameweek] || { gameweek: m.gameweek, players: [] };
          const oppEntryId = m.entry_id_1 === myEntry.id ? m.entry_id_2 : m.entry_id_1;
          byGameweek[m.gameweek].opponent_name = oppEntryId ? (opponentNameByEntryId[oppEntryId] || 'Unknown') : null;
          byGameweek[m.gameweek].bye = !oppEntryId;
          byGameweek[m.gameweek].settled = m.settled;
          byGameweek[m.gameweek].gap = m.gap;
          byGameweek[m.gameweek].won = m.settled ? (m.winner_entry_id === myEntry.id) : null;
        });

        const weeks = Object.values(byGameweek).sort((a, b) => a.gameweek - b.gameweek);
        return res.status(200).json({ entry: myEntry, weeks, player_name: viewedPlayerName });
      }

      const stockmarketMatchup = params.get('stockmarket_matchup');
      if (stockmarketMatchup === 'true' && tournamentId) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user } } = await supabaseAdmin.auth.getUser(token);
        if (!user) return res.status(401).json({ error: 'Invalid token' });

        const { data: myEntry } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries')
          .select('*').eq('tournament_id', tournamentId).eq('user_id', user.id).maybeSingle();
        if (!myEntry) return res.status(200).json({ entry: null });

        // A relegated entry is genuinely out of active competition — no
        // more weekly matchups, no live value movement. Returning early
        // here means the frontend can show clear "you've been relegated"
        // messaging instead of a live "LIVE vs [opponent]" matchup that
        // shouldn't exist anymore. Confirmed as a real gap: this endpoint
        // previously had no awareness of relegation status at all, so a
        // relegated user kept seeing themselves in an active, live
        // matchup indefinitely.
        if (myEntry.relegated) {
          // A returning user needs real context, not just "you're out" —
          // their own value at the moment of the cut, and where the
          // actual cutoff line was (the highest value among everyone cut
          // in that same stage), so it's genuinely clear why, not just that.
          let cutoffValue = null;
          if (myEntry.relegated_at_gameweek) {
            const { data: sameStageEntries } = await supabaseAdmin
              .schema('stockmarket').from('tournament_entries')
              .select('value_at_relegation')
              .eq('tournament_id', tournamentId).eq('relegated', true).eq('relegated_at_gameweek', myEntry.relegated_at_gameweek);
            const values = (sameStageEntries || []).map(e => e.value_at_relegation).filter(v => v !== null && v !== undefined);
            if (values.length > 0) cutoffValue = Math.max(...values);
          }
          return res.status(200).json({
            entry: myEntry,
            relegated: true,
            relegated_at_gameweek: myEntry.relegated_at_gameweek || null,
            value_at_relegation: myEntry.value_at_relegation !== null && myEntry.value_at_relegation !== undefined ? myEntry.value_at_relegation : myEntry.current_value,
            cutoff_value: cutoffValue,
            opponent: null, matchup: null, live: null, live_debug: null
          });
        }

        const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
        const currentGw = clock ? clock.current_gameweek : null;

        const { data: matchup } = await supabaseAdmin
          .schema('stockmarket').from('matchups')
          .select('*').eq('tournament_id', tournamentId).eq('gameweek', currentGw)
          .or(`entry_id_1.eq.${myEntry.id},entry_id_2.eq.${myEntry.id}`)
          .maybeSingle();

        let opponentEntry = null;
        let opponentName = null;
        if (matchup) {
          const opponentId = matchup.entry_id_1 === myEntry.id ? matchup.entry_id_2 : matchup.entry_id_1;
          if (opponentId) {
            const { data: oppData } = await supabaseAdmin
              .schema('stockmarket').from('tournament_entries')
              .select('id, user_id, squad_players, current_value, last_week_value, start_value').eq('id', opponentId).maybeSingle();
            opponentEntry = oppData;
            if (opponentEntry) {
              const { data: oppUser } = await supabaseAdmin.from('users').select('username, display_name').eq('id', opponentEntry.user_id).maybeSingle();
              opponentName = pickDisplayName(oppUser);
            }
          }
        }

        const { data: tForMult } = await supabaseAdmin
          .schema('stockmarket').from('tournaments')
          .select('cost_multiplier').eq('id', tournamentId).maybeSingle();
        const costMultiplier = (tForMult && tForMult.cost_multiplier) || 1;

        // Player photos for both squads — same FPL resource pattern used
        // for the pre-lock draft preview.
        const myIds = (myEntry.squad_players || []).filter(s => !s.empty).map(s => s.player_id);
        const oppIds = opponentEntry ? (opponentEntry.squad_players || []).filter(s => !s.empty).map(s => s.player_id) : [];
        const photoIds = [...new Set([...myIds, ...oppIds])];
        const { data: photoRows } = photoIds.length > 0
          ? await masterDb.from('players').select('id, photo, custom_photo_url, status, news, starts, rank_tier').in('id', photoIds)
          : { data: [] };
        const photoByPid = {};
        const bioByPid = {};
        (photoRows || []).forEach(p => {
          photoByPid[p.id] = p.custom_photo_url || (p.photo ? `https://resources.premierleague.com/premierleague/photos/players/250x250/p${p.photo.replace('.jpg', '')}.png` : null);
          bioByPid[p.id] = { status: p.status || 'a', news: p.news || '', appearances: p.starts || 0, rank_tier: p.rank_tier || null };
        });
        const withPhotos = (squad) => (squad || []).map(s => s.empty ? s : {
          ...s, photo: photoByPid[s.player_id] || null,
          ...(bioByPid[s.player_id] || { status: 'a', news: '', appearances: 0, rank_tier: null })
        });

        // Real match status per team this gameweek — needed to tell apart
        // "hasn't kicked off yet", "match live right now", and "match
        // finished" for each player, not just their final minutes.
        const { data: gwMatches } = currentGw
          ? await masterDb.from('matches').select('home_team, away_team, status').eq('gameweek', currentGw)
          : { data: [] };
        const matchStatusByTeam = {};
        (gwMatches || []).forEach(m => {
          matchStatusByTeam[m.home_team] = m.status;
          matchStatusByTeam[m.away_team] = m.status;
        });
        const withMatchStatus = (squad) => (squad || []).map(s => s.empty ? s : {
          ...s, match_status: matchStatusByTeam[s.team] || null
        });

        const mySquadWithComparison = withMatchStatus(withPhotos(myEntry.squad_players));
        if (opponentEntry) opponentEntry.squad_players = withMatchStatus(withPhotos(opponentEntry.squad_players));

        // If this week's matchup exists but hasn't been finally settled
        // yet, compute a LIVE, provisional view — every event funds
        // directly from the opponent, evenly, updating in real time as
        // stats come in — the exact same mechanic as the real final
        // settlement, just not yet persisted. Purely a display
        // computation until GW${currentGw} actually finishes.
        let liveMine = null, liveOpponent = null, liveDebug = null;
        if (matchup && opponentEntry && !matchup.settled) {
          try {
            const myPlayerIds = mySquadWithComparison.filter(s => !s.empty).map(s => s.player_id);
            const oppPlayerIds = (opponentEntry.squad_players || []).filter(s => !s.empty).map(s => s.player_id);
            const allIds = [...new Set([...myPlayerIds, ...oppPlayerIds])];
            const { data: statRows, error: statErr } = allIds.length > 0
              ? await masterDb.from('player_gameweek_stats').select('*').eq('gameweek', currentGw).in('player_id', allIds)
              : { data: [], error: null };

            // Only count stats for teams whose match has actually started
            // (live or finished). In production FPL only supplies stats
            // once games play, so this is automatic — but our test rig
            // pre-stages a whole gameweek's stats in advance, and without
            // this filter values would visibly move before "kickoff".
            const { data: gwMatchStatus } = await masterDb
              .from('matches').select('home_team, away_team, status').eq('gameweek', currentGw);
            const startedTeams = new Set();
            (gwMatchStatus || []).forEach(m => {
              if (m.status === 'live' || m.status === 'finished') { startedTeams.add(m.home_team); startedTeams.add(m.away_team); }
            });
            const statsByPid = {};
            (statRows || []).forEach(s => { if (startedTeams.has(s.team)) statsByPid[s.player_id] = s; });
            const concededByTeam = await getTeamGoalsConcededMap(masterDb, currentGw);

            const { provA, provB } = computeUnifiedSettlement(
              mySquadWithComparison, opponentEntry.squad_players || [], statsByPid, concededByTeam, costMultiplier
            );
            const mapOut = (p) => ({
              player_id: p.player_id, name: p.name, position: p.position, team: p.team, is_sub: p.is_sub,
              liveValue: p.liveValue, liveContribution: (p.received || 0) - (p.paid || 0),
              received: p.received || 0, paid: p.paid || 0,
              ownEventNet: (p.ownEventReceived || 0) - (p.ownEventPaid || 0),
              liveStats: p.gwStats, shortBy: p.shortBy || 0
            });
            liveMine = provA.map(mapOut);
            liveOpponent = provB.map(mapOut);
            liveDebug = {
              currentGw, allIdsCount: allIds.length, allIds,
              statErr: statErr ? statErr.message : null,
              statRowsFound: (statRows || []).length,
              matchedStatsForMyIds: myPlayerIds.map(id => ({ id, hasStats: !!statsByPid[id], stats: statsByPid[id] || null }))
            };
          } catch (liveErr) {
            console.error('computeUnifiedSettlement (live) failed:', liveErr);
            liveDebug = { error: liveErr.message, stack: liveErr.stack };
          }
        }

        const { data: relegationStages } = await supabaseAdmin
          .schema('stockmarket').from('tournament_stages')
          .select('stage_number, trigger_gameweek, relegate_count, applied')
          .eq('tournament_id', tournamentId).order('stage_number', { ascending: true });

        return res.status(200).json({
          entry: { ...myEntry, squad_players: mySquadWithComparison },
          opponent: opponentEntry,
          matchup: matchup || null,
          live_debug: liveDebug,
          gameweek: currentGw,
          relegation_stages: relegationStages || [],
          live: liveMine ? { mine: liveMine, opponent: liveOpponent } : null,
          opponent_name: opponentName,
          cost_multiplier: costMultiplier,
          relegated: !!myEntry.relegated
        });
      }

// Supabase caps any single select at 1000 rows by default — silently,
// with no error, no truncated flag, nothing. A full-tournament export
// (34 entrants x 6 players x 38 gameweeks) blows past that easily, so
// every query in the export path pages through with .range() until it
// genuinely runs out, rather than trusting whatever the first page returns.
async function fetchAllRows(queryFactory, pageSize = 1000) {
  let all = [];
  let from = 0;
  while (true) {
    const { data, error } = await queryFactory().range(from, from + pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    all = all.concat(data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

      // Full-tournament export for offline analysis — admin only. Every
      // entrant's per-gameweek player breakdown plus every logged
      // sell/buy transaction, each row tagged with which user it belongs
      // to. The frontend turns this into a two-sheet Excel file.
      // TEMPORARY DEBUG TOOL — DELETE BEFORE REAL LAUNCH. Dumps the exact
      // mid-settlement state for one matchup: every player's computed
      // event amounts (before settlement) and their final received/paid
      // (after settlement), so the real math can be checked precisely
      // instead of reverse-engineered from an export. Admin only.
      // The tournament's own `gameweek` column is set once at creation
      // and never updated again — actual progress is tracked entirely via
      // the shared master_clock. This gives the admin UI (and anywhere
      // else) the real current gameweek instead of that stale value.
      const stockmarketCurrentGameweek = params.get('stockmarket_current_gameweek');
      if (stockmarketCurrentGameweek === 'true') {
        const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
        return res.status(200).json({ current_gameweek: clock ? clock.current_gameweek : null });
      }

      // Real transfer deadline for the "Transfers open until..." banner —
      // the next gameweek's actual first kickoff, same source of truth
      // the sell/buy enforcement below checks against.
      const stockmarketTransferDeadline = params.get('stockmarket_transfer_deadline');
      if (stockmarketTransferDeadline === 'true') {
        const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
        const currentGW = clock ? clock.current_gameweek : null;
        if (!currentGW) return res.status(200).json({ open: true, deadline_epoch: null });

        const tdTournamentId = params.get('tournament_id');
        const windowCheck = tdTournamentId
          ? await isStockMarketTransferWindowOpen(masterDb, supabaseAdmin, tdTournamentId, currentGW)
          : { open: true, reason: null };

        // While open, the deadline shown is THIS gameweek's own kickoff
        // (the window closes the moment it starts) — not next gameweek's,
        // which was the old, incorrect framing.
        const { data: gwMatches } = await masterDb.from('matches').select('kickoff_time').eq('gameweek', currentGW);
        const earliestKickoffMs = (gwMatches || []).reduce((min, m) => {
          const t = new Date(m.kickoff_time).getTime();
          return (min === null || t < min) ? t : min;
        }, null);
        const deadlineEpoch = earliestKickoffMs !== null ? Math.floor(earliestKickoffMs / 1000) : null;

        // If a tournament_id is given and the caller is authenticated,
        // also check whether THIS user has already used their one
        // transfer for the current gameweek — the window being open
        // doesn't mean THEY can do anything more with it.
        let alreadyTransferred = false;
        if (tdTournamentId) {
          const authHeader = req.headers.authorization;
          if (authHeader) {
            const { data: { user: tdUser } } = await supabaseAdmin.auth.getUser(authHeader.replace('Bearer ', ''));
            if (tdUser) {
              const { data: tdEntry } = await supabaseAdmin
                .schema('stockmarket').from('tournament_entries')
                .select('last_transfer_gameweek').eq('tournament_id', tdTournamentId).eq('user_id', tdUser.id).maybeSingle();
              if (tdEntry && tdEntry.last_transfer_gameweek && tdEntry.last_transfer_gameweek >= currentGW) {
                alreadyTransferred = true;
              }
            }
          }
        }

        return res.status(200).json({
          current_gameweek: currentGW, next_gameweek: currentGW + 1,
          open: windowCheck.open, reason: windowCheck.reason,
          deadline_epoch: windowCheck.open ? deadlineEpoch : null,
          already_transferred: alreadyTransferred
        });
      }

      // Checks each player's actual photo URL against FPL's CDN (a real
      // network request, not just "does the DB have a code stored") and
      // records true/false on players.photo_verified. Paginated via
      // offset/batch_size — the admin UI calls this repeatedly until
      // `done` comes back true, since checking all ~840 players in one
      // request would risk hitting the serverless function's time limit.
      const verifyPlayerPhotos = params.get('verify_player_photos');
      if (verifyPlayerPhotos === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user: verifyUser }, error: verifyAuthError } = await supabaseAdmin.auth.getUser(token);
        if (verifyAuthError || !verifyUser) return res.status(401).json({ error: 'Invalid token' });
        const { data: verifyCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', verifyUser.id).maybeSingle();
        if (!verifyCaller || !verifyCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const offset = parseInt(params.get('offset') || '0', 10);
        const batchSize = Math.min(parseInt(params.get('batch_size') || '25', 10), 50);

        const { count: totalCount } = await masterDb.from('players').select('id', { count: 'exact', head: true });
        const { data: teamRows } = await masterDb.from('teams').select('id, name');
        const teamNameById = {};
        (teamRows || []).forEach(t => { teamNameById[t.id] = t.name; });

        const { data: batchPlayers, error: batchErr } = await masterDb
          .from('players').select('id, web_name, team, photo')
          .order('id', { ascending: true })
          .range(offset, offset + batchSize - 1);
        if (batchErr) return res.status(500).json({ error: 'Failed to load players', detail: batchErr.message });

        const results = [];
        for (const p of (batchPlayers || [])) {
          const teamName = teamNameById[p.team] || 'Unknown';
          if (!p.photo) {
            await masterDb.from('players').update({ photo_verified: false }).eq('id', p.id);
            results.push({ id: p.id, web_name: p.web_name, team: teamName, verified: false, reason: 'no photo code stored' });
            continue;
          }
          const url = `${FPL_PHOTO_URL}${p.photo.replace('.jpg', '')}.png`;
          let ok = false;
          try {
            const resp = await fetch(url);
            ok = resp.ok;
          } catch (e) {
            ok = false;
          }
          await masterDb.from('players').update({ photo_verified: ok }).eq('id', p.id);
          results.push({ id: p.id, web_name: p.web_name, team: teamName, verified: ok });
        }

        const nextOffset = offset + batchSize;
        const done = nextOffset >= (totalCount || 0);
        return res.status(200).json({
          processed: results.length,
          offset, next_offset: nextOffset, total: totalCount || 0, done,
          missing_this_batch: results.filter(r => !r.verified).map(r => ({ web_name: r.web_name, team: r.team })),
          results
        });
      }

      // Feeds the "Upload Player Photo" dropdown — everyone currently
      // confirmed missing a working photo (run Player Photo Verification
      // first if this looks stale/incomplete).
      const missingPhotoPlayers = params.get('missing_photo_players');
      if (missingPhotoPlayers === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user: mpUser }, error: mpAuthError } = await supabaseAdmin.auth.getUser(token);
        if (mpAuthError || !mpUser) return res.status(401).json({ error: 'Invalid token' });
        const { data: mpCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', mpUser.id).maybeSingle();
        if (!mpCaller || !mpCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { data: teamRows } = await masterDb.from('teams').select('id, name');
        const teamNameById = {};
        (teamRows || []).forEach(t => { teamNameById[t.id] = t.name; });

        const { data: missing } = await masterDb
          .from('players').select('id, web_name, team')
          .eq('photo_verified', false)
          .order('web_name', { ascending: true });

        return res.status(200).json({
          players: (missing || []).map(p => ({ id: p.id, web_name: p.web_name, team: teamNameById[p.team] || 'Unknown' }))
        });
      }

      // Shows any player IDs FPL has reassigned to a different real
      // player since we started watching — logged automatically by
      // sync-players every time it runs.
      const playerIdChanges = params.get('player_id_changes');
      if (playerIdChanges === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user: picUser }, error: picAuthError } = await supabaseAdmin.auth.getUser(token);
        if (picAuthError || !picUser) return res.status(401).json({ error: 'Invalid token' });
        const { data: picCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', picUser.id).maybeSingle();
        if (!picCaller || !picCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { data: changes, error: changesErr } = await masterDb
          .from('player_id_change_log').select('*').order('detected_at', { ascending: false }).limit(100);
        if (changesErr) return res.status(500).json({ error: changesErr.message });
        return res.status(200).json({ changes: changes || [] });
      }

      const stockmarketDebugSettlement = params.get('stockmarket_debug_settlement');
      if (stockmarketDebugSettlement === 'true' && tournamentId) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user: debugUser }, error: debugAuthError } = await supabaseAdmin.auth.getUser(token);
        if (debugAuthError || !debugUser) return res.status(401).json({ error: 'Invalid token' });
        const { data: debugCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', debugUser.id).maybeSingle();
        if (!debugCaller || !debugCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const debugEntryId = params.get('entry_id');
        const debugGameweek = parseInt(params.get('gameweek'));
        if (!debugEntryId || !debugGameweek) return res.status(400).json({ error: 'entry_id and gameweek are required' });

        try {
          const { data: matchup } = await supabaseAdmin
            .schema('stockmarket').from('matchups')
            .select('*').eq('tournament_id', tournamentId).eq('gameweek', debugGameweek)
            .or(`entry_id_1.eq.${debugEntryId},entry_id_2.eq.${debugEntryId}`).maybeSingle();
          if (!matchup) return res.status(404).json({ error: 'No matchup found for that entry/gameweek' });

          const otherEntryId = matchup.entry_id_1 === debugEntryId ? matchup.entry_id_2 : matchup.entry_id_1;
          const { data: entryA } = await supabaseAdmin.schema('stockmarket').from('tournament_entries').select('*').eq('id', debugEntryId).maybeSingle();
          const { data: entryB } = await supabaseAdmin.schema('stockmarket').from('tournament_entries').select('*').eq('id', otherEntryId).maybeSingle();

          const { data: tRow } = await supabaseAdmin.schema('stockmarket').from('tournaments').select('cost_multiplier').eq('id', tournamentId).maybeSingle();
          const costMultiplier = (tRow && tRow.cost_multiplier) || 1;

          const allPlayerIds = [...new Set([...(entryA.squad_players||[]), ...(entryB.squad_players||[])].filter(s => !s.empty).map(s => s.player_id))];
          const { data: statRows } = allPlayerIds.length > 0
            ? await masterDb.from('player_gameweek_stats').select('*').eq('gameweek', debugGameweek).in('player_id', allPlayerIds)
            : { data: [] };
          const statsByPid = {};
          (statRows || []).forEach(s => { statsByPid[s.player_id] = s; });
          const concededByTeam = await getTeamGoalsConcededMap(masterDb, debugGameweek);

          // Use each player's ACTUAL starting value for this specific
          // gameweek (from the permanent per-gameweek record), not their
          // current value — current value reflects everything that's
          // happened SINCE this gameweek (later settlements, relegation
          // bonuses, transfers), which would make a historical replay
          // wildly wrong. This is what makes verifying a past gameweek
          // apples-to-apples with what was actually recorded.
          const { data: historicalRows } = await supabaseAdmin
            .schema('stockmarket').from('player_gw_history')
            .select('entry_id, player_id, starting_value')
            .in('entry_id', [debugEntryId, otherEntryId]).eq('gameweek', debugGameweek);
          const startingValueByEntryPid = {};
          (historicalRows || []).forEach(h => { startingValueByEntryPid[`${h.entry_id}:${h.player_id}`] = h.starting_value; });
          const applyHistoricalStart = (squad, eId) => (squad || []).map(s => {
            if (s.empty) return s;
            const key = `${eId}:${s.player_id}`;
            return startingValueByEntryPid[key] !== undefined ? { ...s, value: startingValueByEntryPid[key] } : s;
          });
          const squadAHistorical = applyHistoricalStart(entryA.squad_players, debugEntryId);
          const squadBHistorical = applyHistoricalStart(entryB.squad_players, otherEntryId);
          const missingHistory = squadAHistorical.some(s => !s.empty && startingValueByEntryPid[`${debugEntryId}:${s.player_id}`] === undefined)
            || squadBHistorical.some(s => !s.empty && startingValueByEntryPid[`${otherEntryId}:${s.player_id}`] === undefined);

          const provA = prepSquadForSettlement(squadAHistorical, statsByPid, concededByTeam, costMultiplier);
          const provB = prepSquadForSettlement(squadBHistorical, statsByPid, concededByTeam, costMultiplier);

          // Deep-clone the pre-settlement state (events + starting
          // liveValue) before settleUnified mutates provA/provB in place.
          const before = {
            entry_a: provA.map(p => ({ name: p.name, position: p.position, liveValue: p.liveValue, events: p.events })),
            entry_b: provB.map(p => ({ name: p.name, position: p.position, liveValue: p.liveValue, events: p.events }))
          };

          settleUnified(provA, provB);

          const after = {
            entry_a: provA.map(p => ({ name: p.name, liveValue: p.liveValue, received: p.received || 0, paid: p.paid || 0, shortBy: p.shortBy || 0 })),
            entry_b: provB.map(p => ({ name: p.name, liveValue: p.liveValue, received: p.received || 0, paid: p.paid || 0, shortBy: p.shortBy || 0 }))
          };

          return res.status(200).json({
            tournament_id: tournamentId, gameweek: debugGameweek, cost_multiplier: costMultiplier,
            entry_a_id: debugEntryId, entry_b_id: otherEntryId,
            starting_capacity_a: before.entry_a.reduce((s, p) => s + p.liveValue, 0),
            starting_capacity_b: before.entry_b.reduce((s, p) => s + p.liveValue, 0),
            used_historical_starting_values: !missingHistory,
            warning: missingHistory ? 'Some players had no historical starting_value record for this gameweek — their CURRENT value was used instead, which may not match what actually happened.' : null,
            before, after
          });
        } catch (err) {
          console.error('stockmarket_debug_settlement error:', err);
          return res.status(500).json({ error: err.message });
        }
      }


      const platformBackup = params.get('admin_full_platform_backup');
      if (platformBackup === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user: backupUser }, error: backupAuthError } = await supabaseAdmin.auth.getUser(token);
        if (backupAuthError || !backupUser) return res.status(401).json({ error: 'Invalid token' });

        const { data: backupCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', backupUser.id).maybeSingle();
        if (!backupCaller || !backupCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        try {
          // Every table holding real, irreplaceable user data — accounts,
          // money, and every tournament type's entries and picks. Not
          // included: public.teams/players/matches (confirmed empty,
          // real football data lives in the separate master project and
          // is re-syncable from the FPL API if ever needed, unlike
          // anything here).
          // Supabase returns at most 1,000 rows per request, so bigger tables
          // (predictions already has 1,150 rows) are read in pages of 1,000
          // ordered by id; otherwise the backup silently missed rows.
          const allRows = async (makeQuery) => {
            const rows = [];
            for (let from = 0; ; from += 1000) {
              const { data, error } = await makeQuery().order('id', { ascending: true }).range(from, from + 999);
              if (error) return { data: null, error };
              rows.push(...(data || []));
              if (!data || data.length < 1000) return { data: rows, error: null };
            }
          };
          const [
            users, walletTx, adminMessages, masterClock,
            predTournaments, predEntries, predictions, predHistory, gwSummary,
            lmsTournaments, lmsEntries, lmsPicks,
            stockTournaments, stockEntries, stockMarket, stockConfig, stockStages, stockTx, stockAudit, stockMatchups, stockHistory,
            fantasyTournaments, fantasyEntries, fantasyHistory
          ] = await Promise.all([
            allRows(() => supabaseAdmin.from('users').select('*')),
            allRows(() => supabaseAdmin.from('wallet_transactions').select('*')),
            allRows(() => supabaseAdmin.from('admin_messages').select('*')),
            allRows(() => supabaseAdmin.from('master_clock').select('*')),
            allRows(() => supabaseAdmin.schema('predictions').from('tournaments').select('*')),
            allRows(() => supabaseAdmin.schema('predictions').from('tournament_entries').select('*')),
            allRows(() => supabaseAdmin.schema('predictions').from('predictions').select('*')),
            allRows(() => supabaseAdmin.schema('predictions').from('prediction_history').select('*')),
            allRows(() => supabaseAdmin.schema('predictions').from('gameweek_summary').select('*')),
            allRows(() => supabaseAdmin.schema('lms').from('tournaments').select('*')),
            allRows(() => supabaseAdmin.schema('lms').from('tournament_entries').select('*')),
            allRows(() => supabaseAdmin.schema('lms').from('picks').select('*')),
            allRows(() => supabaseAdmin.schema('stockmarket').from('tournaments').select('*')),
            allRows(() => supabaseAdmin.schema('stockmarket').from('tournament_entries').select('*')),
            allRows(() => supabaseAdmin.schema('stockmarket').from('player_market').select('*')),
            supabaseAdmin.schema('stockmarket').from('config').select('*'),
            allRows(() => supabaseAdmin.schema('stockmarket').from('tournament_stages').select('*')),
            allRows(() => supabaseAdmin.schema('stockmarket').from('transactions').select('*')),
            allRows(() => supabaseAdmin.schema('stockmarket').from('audit_log').select('*')),
            allRows(() => supabaseAdmin.schema('stockmarket').from('matchups').select('*')),
            allRows(() => supabaseAdmin.schema('stockmarket').from('player_gw_history').select('*')),
            allRows(() => supabaseAdmin.schema('fantasy').from('tournaments').select('*')),
            allRows(() => supabaseAdmin.schema('fantasy').from('tournament_entries').select('*')),
            allRows(() => supabaseAdmin.schema('fantasy').from('entry_gameweek_history').select('*'))
          ]);

          // Real football data — separate database, but including it here
          // means the same report can cross-check predictions/picks
          // against actual results without needing two files.
          const [masterTeams, masterPlayers, masterMatches] = await Promise.all([
            allRows(() => masterDb.from('teams').select('*')),
            allRows(() => masterDb.from('players').select('*')),
            allRows(() => masterDb.from('matches').select('*'))
          ]);

          const backup = {
            backup_created_at: new Date().toISOString(),
            public: {
              users: users.data, wallet_transactions: walletTx.data,
              admin_messages: adminMessages.data, master_clock: masterClock.data
            },
            master_data: {
              teams: masterTeams.data, players: masterPlayers.data, matches: masterMatches.data
            },
            predictions: {
              tournaments: predTournaments.data, tournament_entries: predEntries.data,
              predictions: predictions.data, prediction_history: predHistory.data, gameweek_summary: gwSummary.data
            },
            lms: { tournaments: lmsTournaments.data, tournament_entries: lmsEntries.data, picks: lmsPicks.data },
            stockmarket: {
              tournaments: stockTournaments.data, tournament_entries: stockEntries.data,
              player_market: stockMarket.data, config: stockConfig.data, tournament_stages: stockStages.data,
              transactions: stockTx.data, audit_log: stockAudit.data, matchups: stockMatchups.data,
              player_gw_history: stockHistory.data
            },
            fantasy: { tournaments: fantasyTournaments.data, tournament_entries: fantasyEntries.data, entry_gameweek_history: fantasyHistory.data }
          };

          const rowCount = Object.values(backup).reduce((sum, section) => {
            if (typeof section !== 'object' || section === null) return sum;
            return sum + Object.values(section).reduce((s, arr) => s + (Array.isArray(arr) ? arr.length : 0), 0);
          }, 0);

          return res.status(200).json({ success: true, row_count: rowCount, backup });
        } catch (err) {
          console.error('admin_full_platform_backup error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      const stockmarketFullExport = params.get('stockmarket_full_export');
      if (stockmarketFullExport === 'true' && tournamentId) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user: exportUser }, error: exportAuthError } = await supabaseAdmin.auth.getUser(token);
        if (exportAuthError || !exportUser) return res.status(401).json({ error: 'Invalid token' });

        const { data: exportCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', exportUser.id).maybeSingle();
        if (!exportCaller || !exportCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        try {
          const { data: allTournamentEntries } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('id, user_id, relegated, relegated_at_gameweek').eq('tournament_id', tournamentId);

          const entryIds = (allTournamentEntries || []).map(e => e.id);
          const userIds = (allTournamentEntries || []).map(e => e.user_id);
          const { data: exportUsers } = userIds.length > 0
            ? await usersByIds(supabaseAdmin, userIds, 'id, email')
            : { data: [] };
          const exportEmailByUserId = {};
          (exportUsers || []).forEach(u => { exportEmailByUserId[u.id] = u.email; });

          const entryMeta = {};
          (allTournamentEntries || []).forEach(e => {
            entryMeta[e.id] = { email: exportEmailByUserId[e.user_id] || 'Unknown', relegated: !!e.relegated, relegated_at_gameweek: e.relegated_at_gameweek || null };
          });

          const allHistoryRows = entryIds.length > 0
            ? await fetchAllRows(() => supabaseAdmin.schema('stockmarket').from('player_gw_history').select('*').in('entry_id', entryIds).order('gameweek', { ascending: true }).order('id', { ascending: true }))
            : [];

          const players = (allHistoryRows || []).map(row => ({
            user_email: entryMeta[row.entry_id]?.email || 'Unknown',
            relegated: entryMeta[row.entry_id]?.relegated || false,
            relegated_at_gameweek: entryMeta[row.entry_id]?.relegated_at_gameweek || null,
            ...row
          }));

          let transactions = [];
          let transactionsError = null;
          try {
            const allTransactions = await fetchAllRows(() =>
              supabaseAdmin.schema('stockmarket').from('transactions').select('*').eq('tournament_id', tournamentId).order('gameweek', { ascending: true }).order('id', { ascending: true })
            );
            transactions = (allTransactions || []).map(row => ({
              user_email: entryMeta[row.entry_id]?.email || 'Unknown',
              ...row
            }));
          } catch (txErr) {
            // Most likely cause: the stockmarket.transactions table hasn't
            // been created yet (migration 005 not run). Don't fail the
            // whole export over it — the player history half is still
            // valuable — just flag it clearly instead.
            console.error('Transactions fetch failed in full export:', txErr);
            transactionsError = `Couldn't load transactions — has migration 005_transactions_log.sql been run in TB-PL? (${txErr.message})`;
          }

          return res.status(200).json({ players, transactions, transactions_error: transactionsError });
        } catch (err) {
          console.error('stockmarket_full_export error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Returns all 8 stage slots for the admin "Relegation Stages" panel —
      // any slot not yet configured comes back as a blank template
      // (relegate_count 0, cost_multiplier 1) rather than being omitted,
      // so the admin UI always has exactly 8 rows to render.
      const stockmarketStages = params.get('stockmarket_stages');
      if (stockmarketStages === 'true' && tournamentId) {
        const { data: existingStages } = await supabaseAdmin
          .schema('stockmarket').from('tournament_stages')
          .select('*').eq('tournament_id', tournamentId).order('stage_number', { ascending: true });

        const byNumber = {};
        (existingStages || []).forEach(s => { byNumber[s.stage_number] = s; });

        const stages = [];
        for (let n = 1; n <= 8; n++) {
          if (byNumber[n]) {
            stages.push(byNumber[n]);
          } else {
            stages.push({
              tournament_id: tournamentId, stage_number: n,
              trigger_gameweek: null, relegate_count: 0, cost_multiplier: 1, applied: false
            });
          }
        }
        return res.status(200).json({ stages });
      }

      const stockmarketLockStatus = params.get('stockmarket_lock_status');
      if (stockmarketLockStatus === 'true' && tournamentId) {
        const status = await getStockMarketLockStatus(masterDb, supabaseAdmin, tournamentId);
        return res.status(200).json(status);
      }

      // Live pot reconciliation — admin only. The old audit_log table was
      // written only by the legacy shared-market settlement path and is
      // never touched by the current head-to-head engine, so it always
      // reads empty/stale. This instead checks the real invariant for the
      // current model directly, on demand: every relegation stage moves a
      // relegated entry's ENTIRE value into the survivors, 1-for-1, so the
      // sum of every still-active entry's current_value should always
      // equal (entry_fee x total entries that ever locked a squad),
      // regardless of how many relegation stages have fired. Relegated
      // entries' displayed values are a frozen historical record only —
      // that money already left the live pot the moment they were cut, so
      // it's reported separately rather than added back into the total.
      const stockmarketAudit = params.get('stockmarket_audit');
      if (stockmarketAudit === 'true' && tournamentId) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Invalid token' });

        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { data: tournamentRow, error: tErr } = await supabaseAdmin
          .schema('stockmarket').from('tournaments')
          .select('entry_fee, cost_multiplier').eq('id', tournamentId).maybeSingle();
        if (tErr || !tournamentRow) return res.status(404).json({ error: 'Tournament not found' });

        const { data: allEntries, error: eErr } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries')
          .select('current_value, relegated').eq('tournament_id', tournamentId).eq('squad_locked', true);
        if (eErr) return res.status(500).json({ error: 'Failed to fetch entries', details: eErr.message });

        const totalEntries = (allEntries || []).length;
        const activeEntries = (allEntries || []).filter(e => !e.relegated);
        const relegatedEntries = (allEntries || []).filter(e => e.relegated);

        const expectedPot = (tournamentRow.entry_fee || 0) * totalEntries;
        const actualActiveTotal = activeEntries.reduce((s, e) => s + Math.round(e.current_value || 0), 0);
        const relegatedFrozenTotal = relegatedEntries.reduce((s, e) => s + Math.round(e.current_value || 0), 0);
        const drift = actualActiveTotal - expectedPot;

        // Deep check: replay every settled matchup, every gameweek, using
        // TODAY's live reward values, and compare every player's real
        // recorded Won/Paid against what their actual recorded actions
        // should produce. Only meaningful for gameweeks settled entirely
        // under the current reward values — if FLAT_REWARDS gets tuned
        // again later, older gameweeks would need re-checking against
        // whatever was live when they actually settled.
        const { data: settledMatchups } = await supabaseAdmin
          .schema('stockmarket').from('matchups')
          .select('gameweek, entry_id_1, entry_id_2').eq('tournament_id', tournamentId).eq('settled', true);

        const { data: stageRows } = await supabaseAdmin
          .schema('stockmarket').from('tournament_stages')
          .select('trigger_gameweek, cost_multiplier').eq('tournament_id', tournamentId).eq('applied', true)
          .order('stage_number', { ascending: true });
        const multiplierAtGameweek = (gw) => {
          let m = 1;
          (stageRows || []).forEach(s => { if (s.trigger_gameweek <= gw) m = s.cost_multiplier; });
          return m;
        };

        const allHistoryForAudit = await fetchAllRows(() =>
          supabaseAdmin.schema('stockmarket').from('player_gw_history').select('*').eq('tournament_id', tournamentId)
        );
        const historyByEntryGw = {};
        (allHistoryForAudit || []).forEach(r => {
          const key = `${r.entry_id}:${r.gameweek}`;
          if (!historyByEntryGw[key]) historyByEntryGw[key] = [];
          historyByEntryGw[key].push(r);
        });

        const buildProvFromHistory = (rows, mult) => rows.map(r => {
          const st = r.stats || {};
          const frozen = !!r.benched || !!st.frozen;
          const events = frozen
            ? { goalAmt: 0, assistAmt: 0, saveAmt: 0, cleanSheetAmt: 0, yellowAmt: 0, redAmt: 0, concededAmt: 0 }
            : computePlayerEventBreakdown(r.position, {
                goals_scored: st.goals || 0, assists: st.assists || 0, yellow_cards: st.yellow_cards || 0,
                red_cards: st.red_cards || 0, clean_sheets: st.clean_sheets || 0, saves: st.saves || 0,
                goals_conceded: st.goals_conceded || 0, team_goals_conceded: st.goals_conceded || 0
              }, mult);
          return { player_id: r.player_id, name: r.name, liveValue: Math.round(r.starting_value || 0), events, received: 0, paid: 0, shortBy: 0, frozen: !!st.frozen };
        });

        const mismatches = [];
        let playerRowsChecked = 0;
        for (const m of (settledMatchups || [])) {
          const rowsA = historyByEntryGw[`${m.entry_id_1}:${m.gameweek}`] || [];
          const rowsB = historyByEntryGw[`${m.entry_id_2}:${m.gameweek}`] || [];
          if (rowsA.length === 0 || rowsB.length === 0) continue;
          const mult = multiplierAtGameweek(m.gameweek);
          const provA = buildProvFromHistory(rowsA, mult);
          const provB = buildProvFromHistory(rowsB, mult);
          settleUnified(provA, provB);

          [[provA, rowsA, m.entry_id_1], [provB, rowsB, m.entry_id_2]].forEach(([prov, rows, entryId]) => {
            prov.forEach(p => {
              playerRowsChecked++;
              const real = rows.find(r => r.player_id === p.player_id);
              if (!real) return;
              const wonDiff = Math.abs((real.win_bonus || 0) - p.received);
              const paidDiff = Math.abs((real.penalty_paid || 0) - p.paid);
              if (wonDiff > 1 || paidDiff > 1) {
                mismatches.push({
                  gameweek: m.gameweek, entry_id: entryId, player: p.name,
                  expected_won: p.received, actual_won: real.win_bonus || 0,
                  expected_paid: p.paid, actual_paid: real.penalty_paid || 0
                });
              }
            });
          });
        }

        return res.status(200).json({
          audit: {
            total_entries: totalEntries,
            active_entries: activeEntries.length,
            relegated_entries: relegatedEntries.length,
            entry_fee: tournamentRow.entry_fee || 0,
            expected_pot: expectedPot,
            actual_active_total: actualActiveTotal,
            drift,
            relegated_frozen_total_informational: relegatedFrozenTotal,
            cost_multiplier: tournamentRow.cost_multiplier || 1,
            ok: Math.abs(drift) <= 1 // 1p tolerance for rounding
          },
          action_audit: {
            matchups_checked: (settledMatchups || []).length,
            player_rows_checked: playerRowsChecked,
            mismatches_found: mismatches.length,
            ok: mismatches.length === 0,
            mismatches: mismatches.slice(0, 50),
            note: 'Checks every settled matchup against TODAY\'s live reward values. Only fully reliable for gameweeks settled entirely under the current FLAT_REWARDS — if those values get tuned again later, run this again right after on a fresh tournament to re-validate.'
          }
        });
      }

      const stockmarketPrices = params.get('stockmarket_prices');
      if (stockmarketPrices === 'true' && tournamentId) {
        const { data: marketRows, error: marketError } = await supabaseAdmin
          .schema('stockmarket').from('player_market')
          .select('*')
          .eq('tournament_id', tournamentId)
          .order('current_value', { ascending: false });

        if (marketError) {
          return res.status(500).json({ error: 'Failed to fetch market', details: marketError.message });
        }
        return res.status(200).json({ market: marketRows || [] });
      }

      // This user's own Stock Market entry — squad, draft-lock state, and
      // portfolio value (with each held player's individual current value).
      const stockmarketState = params.get('stockmarket_state');
      if (stockmarketState === 'true' && tournamentId) {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) {
          return res.status(401).json({ error: 'Invalid token' });
        }

        const { data: entry, error: entryError } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries')
          .select('*')
          .eq('tournament_id', tournamentId)
          .eq('user_id', user.id)
          .maybeSingle();

        if (entryError) {
          return res.status(500).json({ error: 'Failed to fetch entry', details: entryError.message });
        }
        if (!entry) {
          return res.status(200).json({ entry: null });
        }

        const squad = entry.squad_players || [];
        let portfolio = [];
        if (squad.length > 0) {
          const { data: marketRows } = await supabaseAdmin
            .schema('stockmarket').from('player_market')
            .select('*')
            .eq('tournament_id', tournamentId)
            .in('player_id', squad.filter(s => !s.empty).map(s => s.player_id));

          const marketByPid = {};
          (marketRows || []).forEach(m => { marketByPid[m.player_id] = m; });

          const filledIds = squad.filter(s => !s.empty).map(s => s.player_id);
          const { data: photoRows } = filledIds.length > 0
            ? await masterDb.from('players').select('id, photo, custom_photo_url, rank_tier').in('id', filledIds)
            : { data: [] };
          const photoByPid = {};
          const rankTierByPid = {};
          (photoRows || []).forEach(p => {
            photoByPid[p.id] = p.custom_photo_url || (p.photo ? `https://resources.premierleague.com/premierleague/photos/players/250x250/p${p.photo.replace('.jpg', '')}.png` : null);
            rankTierByPid[p.id] = p.rank_tier || null;
          });

          // If the real market hasn't initialized yet (still drafting),
          // compute a live, non-permanent preview from everyone who's
          // currently entered — same formula the real initialization
          // uses, just recalculated fresh each time rather than written
          // to the database. Updates naturally as more people join/draft.
          let previewSlotValue = 0;
          let previewOwnership = {};
          if ((marketRows || []).length === 0) {
            const { data: tournamentRow } = await supabaseAdmin
              .schema('stockmarket').from('tournaments')
              .select('entry_fee')
              .eq('id', tournamentId)
              .maybeSingle();

            const { data: allEntries } = await supabaseAdmin
              .schema('stockmarket').from('tournament_entries')
              .select('squad_players')
              .eq('tournament_id', tournamentId)
              .not('squad_players', 'is', null);

            const entryCount = (allEntries || []).length;
            if (entryCount > 0 && tournamentRow) {
              const previewPot = (tournamentRow.entry_fee || 0) * entryCount;
              previewSlotValue = Math.floor(previewPot / (entryCount * 6));
              (allEntries || []).forEach(e => {
                (e.squad_players || []).forEach(sp => {
                  previewOwnership[sp.player_id] = (previewOwnership[sp.player_id] || 0) + 1;
                });
              });
            }
          }

          portfolio = squad.map(s => {
            if (s.empty) {
              const shortToLabel = { gk: 'Goalkeeper', def: 'Defender', mid: 'Midfielder', fwd: 'Forward' };
              return {
                player_id: null, name: null, position: s.position, position_label: shortToLabel[s.position] || s.position, team: null,
                empty: true, reserved_value: s.reserved_value || 0,
                your_value: s.reserved_value || 0, preview_value: null, market_value: null
              };
            }
            const m = marketByPid[s.player_id] || {};
            const ownership = m.ownership_count || previewOwnership[s.player_id] || 1;
            const posLabel = { 1: 'Goalkeeper', 2: 'Defender', 3: 'Midfielder', 4: 'Forward' }[s.position] || s.position;
            const previewValue = previewSlotValue > 0
              ? previewSlotValue * (previewOwnership[s.player_id] || 1)
              : null;
            const sharedShare = m.current_value != null ? Math.round(m.current_value / ownership) : null;
            const lastWeekShare = m.last_week_value != null ? Math.round(m.last_week_value / ownership) : null;
            const yourValue = sharedShare !== null ? sharedShare + (s.bonus_value || 0) : null;
            const yourLastWeekValue = lastWeekShare !== null ? lastWeekShare + (s.bonus_value || 0) : null;
            return {
              player_id: s.player_id,
              name: m.name || s.name || '',
              position: m.position || posLabel || '',
              team: m.team || s.team || '',
              photo: photoByPid[s.player_id] || null,
              rank_tier: rankTierByPid[s.player_id] || null,
              ownership_count: ownership,
              your_value: yourValue,
              value_change: (yourValue !== null && yourLastWeekValue !== null) ? yourValue - yourLastWeekValue : null,
              bonus_value: s.bonus_value || 0,
              preview_value: previewValue,
              market_value: m.current_value != null ? m.current_value : null,
              last_gw_stats: m.last_gw_stats || null,
              is_sub: s.is_sub || false
            };
          });
        }

        // The auto-notice popup should only show once — clear it as soon
        // as it's been delivered to the frontend.
        const autoNotice = entry.pending_auto_notice || null;
        if (autoNotice) {
          await supabaseAdmin.schema('stockmarket').from('tournament_entries')
            .update({ pending_auto_notice: null }).eq('id', entry.id);
        }

        return res.status(200).json({ entry, portfolio, auto_notice: autoNotice });
      }

      const myEntry = params.get('my_entry');
      if (myEntry && tournamentId) {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) {
          return res.status(401).json({ error: 'Invalid token' });
        }

        const { data: entry, error: entryError } = await supabaseAdmin
          .schema(schemaName).from('tournament_entries')
          .select('*')
          .eq('tournament_id', tournamentId)
          .eq('user_id', user.id)
          .maybeSingle();

        if (entryError) {
          return res.status(500).json({ error: 'Failed to fetch entry', details: entryError.message });
        }

        return res.status(200).json({ entry: entry || null });
      }

      // Wallet: the logged-in user's own transaction history + running
      // total owed. Read-only ledger view — nothing here charges or pays
      // anything, it just shows what's already been recorded.
      // Admin — just the polling-paused flag, cheap to check on page load
      const adminPollingStatus = params.get('admin_polling_status');
      if (adminPollingStatus === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Invalid token' });
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { data: clock } = await masterDb.from('master_clock').select('polling_paused').eq('id', 'current').maybeSingle();
        return res.status(200).json({ polling_paused: !!clock?.polling_paused });
      }

      // Admin — match list for the Simulate Match tool, plus whether
      // real polling is currently paused.
      // Admin — row counts for every table a tournament type uses. Lets
      // you actually see there's nothing left over after a delete, rather
      // than just trusting it worked.
      const adminTournamentDataCounts = params.get('admin_tournament_data_counts');
      if (adminTournamentDataCounts) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Invalid token' });
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const tables = TOURNAMENT_SCHEMA_TABLES[adminTournamentDataCounts];
        if (!tables) return res.status(400).json({ error: `Unknown tournament type — must be one of: ${Object.keys(TOURNAMENT_SCHEMA_TABLES).join(', ')}` });

        const counts = {};
        for (const table of tables) {
          const { count, error: countErr } = await supabaseAdmin
            .schema(adminTournamentDataCounts).from(table).select('*', { count: 'exact', head: true });
          counts[table] = countErr ? `error: ${countErr.message}` : (count ?? 0);
        }
        return res.status(200).json({ tournament_type: adminTournamentDataCounts, counts });
      }

      const adminMatchesGw = params.get('admin_matches_for_gameweek');
      if (adminMatchesGw) {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Invalid token' });
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { data: matches, error: matchesErr } = await masterDb
          .from('matches')
          .select('id, home_team, away_team, status, home_score, away_score, kickoff_time')
          .eq('gameweek', parseInt(adminMatchesGw))
          .order('kickoff_time', { ascending: true });
        if (matchesErr) return res.status(500).json({ error: matchesErr.message });

        const { data: clock } = await masterDb.from('master_clock').select('polling_paused').eq('id', 'current').maybeSingle();

        return res.status(200).json({ matches: matches || [], polling_paused: !!clock?.polling_paused });
      }

      const wallet = params.get('wallet');
      if (wallet === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Invalid token' });

        const { data: transactions, error: txError } = await supabaseAdmin
          .from('wallet_transactions')
          .select('*')
          .eq('user_id', user.id)
          .order('created_at', { ascending: false });

        if (txError) return res.status(500).json({ error: 'Failed to load wallet', details: txError.message });

        const owed = (transactions || []).reduce((sum, t) => sum + t.amount, 0);

        // One summary per tournament the user was charged for: what it
        // cost, what's been paid, when it's due, and its status - so the
        // wallet can show a single line per tournament instead of making
        // the user match entry fees to payments themselves.
        const dueDates = await loadPaymentDueDates(supabaseAdmin);
        const today = ukToday();
        const ukDate = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
        const groups = {};
        (transactions || []).forEach(t => {
          if (!t.tournament_id) return;
          const key = `${t.tournament_type}:${t.tournament_id}`;
          if (!groups[key]) groups[key] = { tournament_type: t.tournament_type, tournament_id: t.tournament_id, fee: 0, paid: 0, balance: 0, entered_at: null, last_paid_at: null };
          const g = groups[key];
          g.balance += t.amount;
          if (t.type === 'entry_fee') {
            g.fee += t.amount;
            if (!g.entered_at || t.created_at < g.entered_at) g.entered_at = t.created_at;
          } else if (t.type === 'payment') {
            g.paid += Math.abs(t.amount);
            if (!g.last_paid_at || t.created_at > g.last_paid_at) g.last_paid_at = t.created_at;
          }
        });
        const tournamentSummary = Object.entries(groups)
          .filter(([, g]) => g.fee > 0)
          .map(([key, g]) => {
            const info = dueDates[key] || {};
            const due = info.due || null;
            let status;
            if (g.balance <= 0) {
              status = (due && g.last_paid_at && ukDate(g.last_paid_at) > due) ? 'paid_late' : 'paid';
            } else {
              status = (due && due < today) ? 'overdue' : 'due';
            }
            return { ...g, name: info.name || 'Tournament', payment_due_date: due, status };
          });

        // Until per-user payment references are built, the username is
        // the reference, so payments can be matched on the bank statement.
        const { data: me } = await supabaseAdmin.from('users').select('username').eq('id', user.id).maybeSingle();

        return res.status(200).json({
          owed,
          transactions: transactions || [],
          tournaments: tournamentSummary,
          bank_details: { ...PAYMENT_BANK_DETAILS, reference: me?.username || null }
        });
      }

      // Fresh copy of the current user's own profile row - needed
      // anywhere the cached localStorage user object might be stale
      // (avatar/background changes since last login, for instance).
      const meParam = params.get('me');
      if (meParam === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user: meUser }, error: meAuthError } = await supabaseAdmin.auth.getUser(token);
        if (meAuthError || !meUser) return res.status(401).json({ error: 'Invalid token' });

        const { data: profile, error: profileErr } = await supabaseAdmin
          .from('users').select('*').eq('id', meUser.id).maybeSingle();
        if (profileErr) return res.status(500).json({ error: profileErr.message });

        return res.status(200).json({ user: profile });
      }

      // Admin — Payments & Bookkeeping: every registered user with their
      // running total owed, computed fresh from the ledger every time
      // (never a cached/stored balance that could drift out of sync).
      const adminWalletList = params.get('admin_wallet_list');
      if (adminWalletList === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Invalid token' });

        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { data: allUsers, error: usersError } = await supabaseAdmin
          .from('users')
          .select('id, username, display_name, email, is_verified, first_name, last_name')
          .order('username', { ascending: true });
        if (usersError) return res.status(500).json({ error: 'Failed to load users', details: usersError.message });

        const { data: allTx, error: txError } = await readAllRowsT(() => supabaseAdmin
          .from('wallet_transactions')
          .select('id, user_id, amount, type, tournament_type, tournament_id'));
        if (txError) return res.status(500).json({ error: 'Failed to load transactions', details: txError.message });

        // Overdue = what's still owed on tournaments whose pay-by date
        // has passed, worked out per tournament then totalled per user.
        const dueDates = await loadPaymentDueDates(supabaseAdmin);
        const today = ukToday();
        const perTournament = {};
        (allTx || []).forEach(t => {
          if (!t.tournament_id) return;
          const key = `${t.user_id}|${t.tournament_type}:${t.tournament_id}`;
          perTournament[key] = (perTournament[key] || 0) + t.amount;
        });
        const overdueByUser = {};
        Object.entries(perTournament).forEach(([key, bal]) => {
          if (bal <= 0) return;
          const [uid, tKey] = key.split('|');
          const due = dueDates[tKey]?.due;
          if (due && due < today) overdueByUser[uid] = (overdueByUser[uid] || 0) + bal;
        });

        // owed = running ledger balance; paid = total of every payment
        // recorded, so the panel can show both side by side.
        const owedByUser = {};
        const paidByUser = {};
        (allTx || []).forEach(t => {
          owedByUser[t.user_id] = (owedByUser[t.user_id] || 0) + t.amount;
          if (t.type === 'payment') paidByUser[t.user_id] = (paidByUser[t.user_id] || 0) + Math.abs(t.amount);
        });

        const list = (allUsers || []).map(u => ({
          ...u,
          is_verified: !!u.is_verified,
          owed: owedByUser[u.id] || 0,
          paid: paidByUser[u.id] || 0,
          overdue: overdueByUser[u.id] || 0
        }));

        return res.status(200).json({ users: list });
      }

      // Admin — a single user's full transaction history, for the
      // click-to-expand row in the Payments & Bookkeeping panel.
      const adminWalletDetail = params.get('admin_wallet_detail');
      if (adminWalletDetail === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Invalid token' });

        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const targetUserId = params.get('user_id');
        if (!targetUserId) return res.status(400).json({ error: 'user_id is required' });

        const { data: transactions, error: txError } = await supabaseAdmin
          .from('wallet_transactions')
          .select('*')
          .eq('user_id', targetUserId)
          .order('created_at', { ascending: false });

        if (txError) return res.status(500).json({ error: 'Failed to load transactions', details: txError.message });

        return res.status(200).json({ transactions: transactions || [] });
      }

      // Admin — Payments & Bookkeeping: a full audit log of every payment
      // ever recorded (both the old lump-sum kind and the new per-
      // tournament kind), with the username and real tournament name
      // attached so it reads as an actual receipt rather than raw ids.
      // Grouped by payment_batch_id so one real £20 payment covering two
      // tournaments still shows as one payment with two line items,
      // not two unrelated-looking rows.
      const adminPaymentHistory = params.get('admin_payment_history');
      if (adminPaymentHistory === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Invalid token' });

        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { data: paymentsAll, error: payErr } = await readAllRowsT(() => supabaseAdmin
          .from('wallet_transactions')
          .select('*')
          .eq('type', 'payment'));
        const payments = (paymentsAll || []).sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        if (payErr) return res.status(500).json({ error: payErr.message });

        // Owed lines: for every user + tournament pair, the ledger total
        // (entry fees minus payments for that tournament). Anything still
        // above zero is money outstanding, shown alongside the payments
        // so the history reads as paid AND owed in one place.
        const { data: tournamentTx, error: ttErr } = await readAllRowsT(() => supabaseAdmin
          .from('wallet_transactions')
          .select('id, user_id, amount, type, tournament_type, tournament_id, created_at')
          .not('tournament_id', 'is', null));
        if (ttErr) return res.status(500).json({ error: ttErr.message });

        const owedGroups = {};
        (tournamentTx || []).forEach(t => {
          const key = `${t.user_id}:${t.tournament_type}:${t.tournament_id}`;
          if (!owedGroups[key]) owedGroups[key] = { user_id: t.user_id, tournament_type: t.tournament_type, tournament_id: t.tournament_id, amount: 0, created_at: null };
          owedGroups[key].amount += t.amount;
          if (t.type === 'entry_fee' && (!owedGroups[key].created_at || t.created_at < owedGroups[key].created_at)) {
            owedGroups[key].created_at = t.created_at;
          }
        });
        const dueDates = await loadPaymentDueDates(supabaseAdmin);
        const today = ukToday();
        const owedRows = Object.values(owedGroups)
          .filter(g => g.amount > 0)
          .map(g => {
            const due = dueDates[`${g.tournament_type}:${g.tournament_id}`]?.due || null;
            return { ...g, kind: 'owed', payment_due_date: due, overdue: !!(due && due < today), created_at: g.created_at || new Date(0).toISOString() };
          });

        const allRows = [...(payments || []).map(p => ({ ...p, kind: 'paid' })), ...owedRows];

        const userIds = [...new Set(allRows.map(p => p.user_id))];
        const { data: users } = await usersByIds(supabaseAdmin, userIds, 'id, username, display_name');
        const userMap = {};
        (users || []).forEach(u => { userMap[u.id] = u.display_name || u.username; });

        // Real tournament names, looked up per schema rather than
        // trusting the transaction's own description text to stay
        // accurate if a tournament gets renamed later.
        const namesByTypeAndId = {};
        for (const schema of PAYMENT_SCHEMAS) {
          const ids = [...new Set(allRows.filter(p => p.tournament_type === schema && p.tournament_id).map(p => p.tournament_id))];
          if (ids.length === 0) continue;
          const { data: tRows } = await supabaseAdmin.schema(schema).from('tournaments').select('id, name').in('id', ids);
          (tRows || []).forEach(t => { namesByTypeAndId[`${schema}:${t.id}`] = t.name; });
        }

        const enriched = allRows.map(p => ({
          ...p,
          username: userMap[p.user_id] || 'Unknown user',
          tournament_name: p.tournament_id ? (namesByTypeAndId[`${p.tournament_type}:${p.tournament_id}`] || 'Unknown tournament') : null
        }));

        return res.status(200).json({ payments: enriched });
      }

      // Admin-only: unacknowledged warning/error entries from
      // platform_event_log — what the admin dashboard banner reads to
      // show "X issues need attention" without anyone needing to
      // remember to ask about it. Info-severity events aren't surfaced
      // here (they're routine, not something needing action) but stay
      // queryable directly for anyone digging deeper into what happened.
      const eventLogSummary = params.get('event_log_summary');
      if (eventLogSummary === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
        const token = authHeader.replace('Bearer ', '');
        const { data: { user: elsUser } } = await supabaseAdmin.auth.getUser(token);
        if (!elsUser) return res.status(401).json({ error: 'Invalid token' });
        const { data: elsCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', elsUser.id).maybeSingle();
        if (!elsCaller || !elsCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { data: issues, error: issuesErr } = await supabaseAdmin
          .from('platform_event_log')
          .select('*')
          .eq('acknowledged', false)
          .in('severity', ['warning', 'error'])
          .order('created_at', { ascending: false })
          .limit(50);
        if (issuesErr) return res.status(500).json({ error: issuesErr.message });

        return res.status(200).json({
          count: (issues || []).length,
          error_count: (issues || []).filter(i => i.severity === 'error').length,
          warning_count: (issues || []).filter(i => i.severity === 'warning').length,
          issues: issues || []
        });
      }

      // Notification bell: active admin broadcast messages, plus real
      // pending-action items computed from the user's actual state in
      // each tournament they're entered in (clears itself automatically
      // once the action is done — nothing to dismiss manually).
      const notifications = params.get('notifications');
      if (notifications === 'true') {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) {
          return res.status(401).json({ error: 'Invalid token' });
        }

        const { data: adminMessages } = await supabaseAdmin
          .from('admin_messages')
          .select('*')
          .eq('active', true)
          .order('created_at', { ascending: false });

        const actionItems = [];

        try {
          // ---- Predictions: unpredicted matches in the current gameweek ----
          const { data: predTournament } = await supabaseAdmin
            .schema('predictions').from('tournaments')
            .select('id').eq('status', 'live').limit(1).maybeSingle();

          if (predTournament) {
            const { data: predEntry } = await supabaseAdmin
              .schema('predictions').from('tournament_entries')
              .select('id').eq('tournament_id', predTournament.id).eq('user_id', user.id).maybeSingle();

            if (predEntry) {
              const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
              const gw = clock?.current_gameweek;
              if (gw) {
                const { data: gwMatches } = await masterDb.from('matches').select('id, kickoff_time').eq('gameweek', gw);
                const upcoming = (gwMatches || []).filter(m => new Date(m.kickoff_time).getTime() > Date.now());
                if (upcoming.length > 0) {
                  const { data: myPreds } = await supabaseAdmin
                    .schema('predictions').from('predictions')
                    .select('match_id').eq('user_id', user.id).eq('gameweek', gw);
                  const predictedIds = new Set((myPreds || []).map(p => p.match_id));
                  const missing = upcoming.filter(m => !predictedIds.has(m.id));
                  if (missing.length > 0) {
                    actionItems.push({
                      type: 'predictions', href: '/predict',
                      message: `You have ${missing.length} unpredicted match${missing.length === 1 ? '' : 'es'} in Gameweek ${gw}.`
                    });
                  }
                }
              }
            }
          }
        } catch (e) { console.error('notifications: predictions check failed', e); }

        try {
          // ---- Fantasy Manager: entered but no squad saved yet ----
          const { data: fmTournament } = await supabaseAdmin
            .schema('fantasy').from('tournaments')
            .select('id').eq('status', 'live').limit(1).maybeSingle();

          if (fmTournament) {
            const { data: fmEntry } = await supabaseAdmin
              .schema('fantasy').from('tournament_entries')
              .select('squad_players').eq('tournament_id', fmTournament.id).eq('user_id', user.id).maybeSingle();

            if (fmEntry && (!fmEntry.squad_players || fmEntry.squad_players.length === 0)) {
              actionItems.push({ type: 'fantasy', href: '/fantasy-manager', message: 'Your Fantasy Manager squad is empty — build it before the deadline.' });
            }
          }
        } catch (e) { console.error('notifications: fantasy check failed', e); }

        try {
          // ---- Last Man Standing: entered, alive, no pick for the current gameweek ----
          const { data: lmsTournament } = await supabaseAdmin
            .schema('lms').from('tournaments')
            .select('id, gameweek').eq('status', 'live').limit(1).maybeSingle();

          if (lmsTournament) {
            const { data: lmsEntry } = await supabaseAdmin
              .schema('lms').from('tournament_entries')
              .select('id, is_eliminated').eq('tournament_id', lmsTournament.id).eq('user_id', user.id).maybeSingle();

            if (lmsEntry && !lmsEntry.is_eliminated) {
              const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
              const gw = clock?.current_gameweek && clock.current_gameweek >= lmsTournament.gameweek ? clock.current_gameweek : lmsTournament.gameweek;
              const { data: myPick } = await supabaseAdmin
                .schema('lms').from('picks')
                .select('id').eq('tournament_id', lmsTournament.id).eq('user_id', user.id).eq('gameweek', gw).maybeSingle();

              if (!myPick) {
                actionItems.push({ type: 'lms', href: '/last-man-standing', message: `You haven't made your Last Man Standing pick for Gameweek ${gw} yet.` });
              }
            }
          }
        } catch (e) { console.error('notifications: lms check failed', e); }

        try {
          // ---- Stock Market: entered, still drafting, no squad saved yet ----
          const { data: smTournament } = await supabaseAdmin
            .schema('stockmarket').from('tournaments')
            .select('id, status, closes_at').in('status', ['upcoming', 'live']).or('is_test.is.null,is_test.eq.false').limit(1).maybeSingle();

          if (smTournament) {
            const draftOpen = smTournament.status !== 'live' || (smTournament.closes_at && Date.now() < new Date(smTournament.closes_at).getTime());
            const { data: smEntry } = await supabaseAdmin
              .schema('stockmarket').from('tournament_entries')
              .select('squad_players, squad_locked').eq('tournament_id', smTournament.id).eq('user_id', user.id).maybeSingle();

            if (smEntry && !smEntry.squad_locked && (!smEntry.squad_players || smEntry.squad_players.length === 0) && draftOpen) {
              actionItems.push({ type: 'stockmarket', href: '/stock-market-draft', message: "You haven't drafted your Stock Market squad yet." });
            }

            if (smEntry && smEntry.squad_locked && smEntry.squad_players) {
              const emptySlots = smEntry.squad_players.filter(s => s.empty);
              // Positions are stored as gk/def/mid/fwd (older rows may use 1-4).
              const posWord = p => ({ gk: 'goalkeeper', def: 'defender', mid: 'midfielder', fwd: 'forward', 1: 'goalkeeper', 2: 'defender', 3: 'midfielder', 4: 'forward' }[p] || 'player');
              emptySlots.filter(s => s.force_sold_reason === 'left_premier_league').forEach(s => {
                actionItems.push({ type: 'stockmarket', href: '/stock-market',
                  message: `${s.force_sold_player_name || 'One of your players'} left the Premier League — pick a free ${s.force_sold_tier ? s.force_sold_tier + ' ' : ''}${posWord(s.position)} in Stock Market.` });
              });
              const sold = emptySlots.filter(s => s.force_sold_reason !== 'left_premier_league');
              if (sold.length > 0) {
                actionItems.push({ type: 'stockmarket', href: '/stock-market', message: `You have an empty ${sold.map(s => posWord(s.position)).join(', ')} slot${sold.length === 1 ? '' : 's'} to fill in Stock Market.` });
              }
            }
          }
        } catch (e) { console.error('notifications: stockmarket check failed', e); }

        try {
          // ---- Bet Challenges: a challenge you follow has posted a new bet ----
          const { data: myFollows } = await supabaseAdmin.from('bet_challenge_follows').select('challenge_id, last_seen_at').eq('user_id', user.id);
          if (myFollows && myFollows.length) {
            const fIds = myFollows.map(f => f.challenge_id);
            const [{ data: fChs }, { data: fBets }] = await Promise.all([
              supabaseAdmin.from('bet_challenges').select('id, title, user_id, status').in('id', fIds),
              supabaseAdmin.from('bet_challenge_bets').select('challenge_id, step, created_at').in('challenge_id', fIds).eq('status', 'pending')
            ]);
            const fOwnerIds = [...new Set((fChs || []).map(c => c.user_id))];
            const { data: fOwners } = fOwnerIds.length ? await usersByIds(supabaseAdmin, fOwnerIds, 'id, username, display_name') : { data: [] };
            (fBets || []).forEach(b => {
              const f = myFollows.find(x => x.challenge_id === b.challenge_id);
              const c = (fChs || []).find(x => x.id === b.challenge_id);
              if (!f || !c || c.status !== 'active' || new Date(b.created_at) <= new Date(f.last_seen_at)) return;
              const who = pickDisplayName((fOwners || []).find(o => o.id === c.user_id) || {});
              actionItems.push({ type: 'challenge', href: `/challenges?c=${c.id}`, message: `${who} posted bet ${b.step} in "${c.title}" — tap to see it.` });
            });
          }
        } catch (e) { console.error('notifications: challenges check failed', e); }

        return res.status(200).json({ admin_messages: adminMessages || [], action_items: actionItems });
      }

      // Last Man Standing: return this user's full pick history + which
      // teams are already used (so the frontend can grey them out).
      const lmsState = params.get('lms_state');
      if (lmsState === 'true' && tournamentId) {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        const token = authHeader.replace('Bearer ', '');
        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
        if (authError || !user) {
          return res.status(401).json({ error: 'Invalid token' });
        }

        const { data: picks, error: picksError } = await supabaseAdmin
          .schema('lms').from('picks')
          .select('*')
          .eq('tournament_id', tournamentId)
          .eq('user_id', user.id)
          .order('gameweek', { ascending: true });

        if (picksError) {
          return res.status(500).json({ error: 'Failed to fetch picks', details: picksError.message });
        }

        const { data: entry, error: entryError } = await supabaseAdmin
          .schema('lms').from('tournament_entries')
          .select('*')
          .eq('tournament_id', tournamentId)
          .eq('user_id', user.id)
          .maybeSingle();

        if (entryError) {
          return res.status(500).json({ error: 'Failed to fetch entry', details: entryError.message });
        }

        return res.status(200).json({
          entered: !!entry,
          picks: picks || [],
          used_teams: (picks || []).map(p => p.team),
          is_eliminated: entry ? entry.is_eliminated : false,
          eliminated_gameweek: entry ? entry.eliminated_gameweek : null,
          prize_awarded: entry ? (entry.prize_awarded || 0) : 0
        });
      }

      // Return leaderboard for specific tournament
      if (leaderboard && tournamentId) {
        const { data: entries, error: entriesError } = await supabaseAdmin
          .schema(schemaName).from('tournament_entries')
          .select('*')
          .eq('tournament_id', tournamentId)
          .order('entry_points', { ascending: false });
        
        if (entriesError) {
          return res.status(500).json({ error: 'Failed to fetch leaderboard', details: entriesError.message });
        }

        // Fetch usernames separately rather than relying on PostgREST's
        // automatic FK-relationship embedding (users:user_id(...)) — that
        // depends on its schema cache picking up cross-schema foreign keys,
        // which has proven unreliable for this project's custom schemas.
        let usersById = {};
        const userIds = [...new Set((entries || []).map(e => e.user_id))];
        if (userIds.length > 0) {
          const { data: usersData } = await usersByIds(supabaseAdmin, userIds, 'id, username, display_name, avatar_type, avatar_url');
          (usersData || []).forEach(u => { usersById[u.id] = { ...u, avatar_url: pickAvatarUrl(u) }; });
        }

        let scoredEntries = (entries || []).map(e => ({
          ...e,
          users: usersById[e.user_id] || null
        }));

        if (schemaName === 'fantasy' && scoredEntries.length > 0) {
          const allIds = new Set();
          scoredEntries.forEach(e => (e.squad_players || []).forEach(id => allIds.add(id)));

          let pointsMap = {};
          if (allIds.size > 0) {
            const { data: playersData } = await masterDb
              .from('players')
              .select('id, event_points')
              .in('id', Array.from(allIds));
            (playersData || []).forEach(p => {
              pointsMap[p.id] = p.event_points || 0;
            });
          }

          // entry_points is now a genuinely accumulating total, settled
          // once per finished gameweek based on whoever was actually in
          // the squad at the time (settleFantasyGameweekScores) — reading
          // it directly here instead of recomputing it live from the
          // CURRENT squad's players.total_points, which used to let a
          // transfer retroactively inherit credit for points earned
          // before that player even joined the squad. gw_points is still
          // a genuine live preview of the current, in-progress gameweek,
          // which is legitimately supposed to update in real time.
          scoredEntries = scoredEntries.map(e => {
            const squad = e.squad_players || [];
            let gw = 0;
            squad.forEach(pid => {
              const pts = pointsMap[pid] || 0;
              gw += (pid === e.captain_id) ? pts * 2 : pts;
            });
            return { ...e, entry_points: e.entry_points || 0, gw_points: gw };
          }).sort((a, b) => b.entry_points - a.entry_points);
        }

        if (schemaName === 'lms' && scoredEntries.length > 0) {
          const { data: allPicks } = await supabaseAdmin
            .schema('lms').from('picks')
            .select('user_id, gameweek, team')
            .eq('tournament_id', tournamentId);

          const picksByUser = {};
          (allPicks || []).forEach(p => {
            (picksByUser[p.user_id] = picksByUser[p.user_id] || []).push(p);
          });

          scoredEntries = scoredEntries.map(e => {
            const userPicks = (picksByUser[e.user_id] || []).sort((a, b) => a.gameweek - b.gameweek);
            return {
              ...e,
              weeks_survived: userPicks.length,
              last_pick: userPicks.length > 0 ? userPicks[userPicks.length - 1] : null
            };
          }).sort((a, b) => {
            // Alive entrants first (still-in players are all tied at the top
            // until one winner remains — there's no ranking among survivors).
            if (a.is_eliminated !== b.is_eliminated) return a.is_eliminated ? 1 : -1;
            if (a.is_eliminated) {
              // Among the eliminated: whoever lasted the most gameweeks ranks higher.
              return (b.eliminated_gameweek || 0) - (a.eliminated_gameweek || 0);
            }
            return (b.weeks_survived || 0) - (a.weeks_survived || 0);
          });
        }

        // Add rank to each entry
        const rankedEntries = scoredEntries.map((entry, index) => ({
          ...entry,
          rank: index + 1
        }));
        
        return res.status(200).json({
          tournament_id: tournamentId,
          leaderboard: rankedEntries,
          ...(schemaName === 'lms' ? { alive_count: rankedEntries.filter(e => !e.is_eliminated).length } : {})
        });
      }

      // Return a single tournament by id (no leaderboard/join, just details)
      if (tournamentId && !leaderboard) {
        const { data: rawSingleTournament, error: singleError } = await supabase
          .schema(schemaName).from('tournaments')
          .select('*')
          .eq('id', tournamentId)
          .single();

        if (singleError || !rawSingleTournament) {
          return res.status(404).json({ error: 'Tournament not found' });
        }
        const singleTournament = (schemaName === 'champions_league' || schemaName === 'darts')
          ? await promoteIfDeadlinePassed(supabaseAdmin, schemaName, rawSingleTournament)
          : (schemaName === 'predictions' || schemaName === 'lms' || schemaName === 'fantasy')
          ? await (async () => {
              const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
              return promoteIfGameweekReached(supabaseAdmin, masterDb, schemaName, rawSingleTournament, clock ? clock.current_gameweek : null);
            })()
          : rawSingleTournament;

        // Same public-safe draw-status signal as the list endpoint below -
        // this branch is what darts-home.html actually calls (via
        // ?tournament_id=), so it needs the field here too, not just on
        // the list version.
        let drawFinalized = undefined;
        if (schemaName === 'darts') {
          const { data: placeholderRows } = await supabaseAdmin
            .schema('darts').from('players')
            .select('id').eq('tournament_id', tournamentId).eq('is_placeholder', true).limit(1);
          drawFinalized = (placeholderRows || []).length === 0;
        }

        return res.status(200).json({
          tournament: { ...singleTournament, ...(drawFinalized !== undefined ? { draw_finalized: drawFinalized } : {}) }
        });
      }

      let query = supabase
        .schema(schemaName).from('tournaments')
        .select('*')
        .order('closes_at', { ascending: true });

      if (status) {
        query = query.eq('status', status);
      }

      // Stock Market test tournaments (is_test) stay out of every public
      // list (hub cards, /stock-market, profile, history...). Admin asks
      // for them with include_test=true; the test itself is viewed at
      // /stock-market?t=<id>.
      if (schemaName === 'stockmarket' && params.get('include_test') !== 'true') {
        query = query.or('is_test.is.null,is_test.eq.false');
      }

      if (gameweek) {
        query = query.eq('gameweek', gameweek);
      }

      const { data: rawData, error } = await query;

      if (error) {
        return res.status(500).json({ error: 'Failed to fetch tournaments', details: error.message });
      }

      // Same self-heal as the single-tournament lookup above, applied
      // across the whole list. If the caller specifically asked for
      // status=upcoming and a row just got promoted to 'live' here,
      // it's excluded below - it genuinely isn't upcoming anymore, so
      // returning it under that filter would just recreate the exact
      // "stuck in Registering" bug this is fixing.
      let data = rawData;
      if ((schemaName === 'champions_league' || schemaName === 'darts') && (rawData || []).length > 0) {
        data = await Promise.all(rawData.map(t => promoteIfDeadlinePassed(supabaseAdmin, schemaName, t)));
        if (status) data = data.filter(t => t.status === status);
      } else if ((schemaName === 'predictions' || schemaName === 'lms' || schemaName === 'fantasy') && (rawData || []).length > 0) {
        const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
        const currentGw = clock ? clock.current_gameweek : null;
        data = await Promise.all(rawData.map(t => promoteIfGameweekReached(supabaseAdmin, masterDb, schemaName, t, currentGw)));
        if (status) data = data.filter(t => t.status === status);
      }

      // current_entries is only ever incremented by the normal "Enter Now"
      // join flow, so it drifts whenever entries get added any other way
      // (e.g. the admin test-seeding tools) — counting the real rows
      // avoids trusting a cache that's known to go stale.
      const tournamentIds = (data || []).map(t => t.id);
      const realEntryCounts = {};
      if (tournamentIds.length > 0) {
        const { data: entryRows } = await supabaseAdmin
          .schema(schemaName).from('tournament_entries')
          .select('tournament_id').in('tournament_id', tournamentIds);
        (entryRows || []).forEach(e => {
          realEntryCounts[e.tournament_id] = (realEntryCounts[e.tournament_id] || 0) + 1;
        });
      }

      // Darts-only, public-safe signal for whether the real draw has been
      // entered yet. Deliberately not using darts_get_bracket for this -
      // every POST action requires a logged-in user, but the hub's
      // Registering cards are shown to logged-out visitors too, so this
      // has to be answerable from the public GET path.
      const drawFinalizedByTournament = {};
      if (schemaName === 'darts' && tournamentIds.length > 0) {
        const { data: placeholderRows } = await supabaseAdmin
          .schema('darts').from('players')
          .select('tournament_id').in('tournament_id', tournamentIds).eq('is_placeholder', true);
        const stillPlaceholder = new Set((placeholderRows || []).map(p => p.tournament_id));
        tournamentIds.forEach(id => { drawFinalizedByTournament[id] = !stillPlaceholder.has(id); });
      }

      // Calculate time remaining and live prize pool for each tournament
      const now = new Date();
      const formattedData = (data || []).map(t => {
        const closesAt = new Date(t.closes_at);
        const diff = closesAt - now;
        let timeRemaining = null;

        if (diff > 0) {
          const days = Math.floor(diff / (1000 * 60 * 60 * 24));
          const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
          if (days > 0) {
            timeRemaining = `${days} day${days > 1 ? 's' : ''}`;
          } else {
            timeRemaining = `${hours} hour${hours > 1 ? 's' : ''}`;
          }
        }
        
        // Calculate live prize pool from entry fee × real entry count
        const entryFee = parseFloat(t.entry_fee) || 0;
        const currentEntries = realEntryCounts[t.id] ?? (parseInt(t.current_entries) || 0);
        // A Last Man Standing restart keeps its own pot (carried over + mixed fees, kept by syncEntryCount).
        const calculatedPrizePool = t.restart_of ? (t.prize_pool || 0) : entryFee * currentEntries;

        return {
          ...t,
          current_entries: currentEntries, // real count, not the drift-prone cache
          prize_pool: calculatedPrizePool, // Use calculated value, not stored value
          time_remaining: timeRemaining,
          is_full: t.max_entries && currentEntries >= t.max_entries,
          ...(schemaName === 'darts' ? { draw_finalized: drawFinalizedByTournament[t.id] ?? false } : {})
        };
      });

      return res.status(200).json({
        tournaments: formattedData
      });

    } catch (error) {
      console.error('Tournaments GET error:', error);
      return res.status(500).json({ error: 'Internal server error', details: error.message });
    }
  }

  // POST - Create or Join a tournament
  if (req.method === 'POST') {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const token = authHeader.replace('Bearer ', '');
      console.log('Tournaments API - Token received:', token.substring(0, 30) + '...');
      console.log('Tournaments API - SUPABASE_URL:', process.env.SUPABASE_URL);
      
      // Use admin client to verify JWT
      const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);

      if (authError) {
        console.error('Tournaments API - Auth error:', authError);
        return res.status(401).json({ error: 'Invalid or expired token', details: authError.message });
      }
      
      if (!user) {
        console.error('Tournaments API - User not found');
        return res.status(401).json({ error: 'User not found' });
      }
      
      console.log('Tournaments API - User authenticated:', user.id);

      const { action, tournament_id, name, entry_fee, prize_pool, gameweek, end_gameweek, max_entries, closes_at, payment_due_date, squad_players, captain_id, tournament_type, team, pack_type, position, player_id, is_sub } = req.body;
      const schemaName = resolveSchema(tournament_type);

      // Background refresh in ONE call instead of six. live-poll.js used to
      // call six endpoints separately every 2 minutes; this runs exactly the
      // same six pieces of code, in the same order, inside this one request.
      // Nothing about how they work changes - each still has its own 90s
      // shared timer, its own scoring and its own error handling - it just
      // costs one Vercel invocation instead of six. If one part fails, the
      // others still run (same as before).
      if (action === 'poll_all') {
        const runPart = async (handler, fakeReq) => {
          const fakeRes = {
            statusCode: 200, headers: {}, body: null,
            setHeader(k, v) { this.headers[k] = v; return this; },
            getHeader(k) { return this.headers[k]; },
            status(c) { this.statusCode = c; return this; },
            json(b) { this.body = b; return this; },
            send(b) { this.body = b; return this; },
            end() { return this; }
          };
          try {
            await handler(fakeReq, fakeRes);
            let body = fakeRes.body;
            try { if (JSON.stringify(body).length > 2000) body = { note: 'response trimmed' }; } catch (e) { body = null; }
            return { status: fakeRes.statusCode, body };
          } catch (e) {
            console.error('[poll_all] part failed:', e);
            return { status: 500, body: { error: e.message } };
          }
        };
        const authOnly = { authorization: req.headers.authorization, 'content-type': 'application/json' };
        const out = {};
        out.live_scores = await runPart(require('./live-scores.js'), { method: 'POST', headers: {}, query: {}, body: {} });
        out.sync_players = await runPart(require('./sync-players.js'), { method: 'GET', headers: {}, query: {}, body: {} });
        out.sync_fixtures = await runPart(require('./sync-fixtures.js'), { method: 'GET', headers: {}, query: { poll: 'true' }, body: {} });
        out.cl_sync = await runPart(module.exports, { method: 'POST', headers: authOnly, query: {}, body: { action: 'cl_sync' } });
        out.stockmarket_check_deadline = await runPart(module.exports, { method: 'POST', headers: authOnly, query: {}, body: { action: 'stockmarket_check_deadline' } });
        out.sync_current_gameweek_stats = await runPart(module.exports, { method: 'POST', headers: authOnly, query: {}, body: { action: 'sync_current_gameweek_stats' } });
        return res.status(200).json({ success: true, parts: out });
      }

      // CREATE tournament (admin action)
      if (action === 'create') {
        // Real gap fixed here, confirmed during code review: this was
        // labelled "(admin action)" but never actually checked is_admin -
        // any registered, logged-in user could create tournaments.
        const { data: createCallerProfile } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!createCallerProfile || !createCallerProfile.is_admin) {
          return res.status(403).json({ error: 'Admin access required' });
        }
        if (!name || !gameweek) {
          return res.status(400).json({ error: 'name and gameweek are required' });
        }

        // Every display page (Predictions/LMS/Stock Market hero cards) and
        // the wallet charge on join both divide/treat this as pence — but
        // the admin form's "Entry Fee (£)" field is typed in pounds. This
        // converts once here, at the single point of creation, instead of
        // requiring every caller to remember to do it themselves.
        const entryFeePence = Math.round((entry_fee || 0) * 100);
        const prizePoolPence = Math.round((prize_pool || 0) * 100);

        // Stock Market's tournaments table has no prize_pool/top_prize
        // columns at all — confirmed against the real schema, not
        // assumed. The other three schemas do, so this only needs to be
        // conditional here rather than everywhere.
        // Real bug fixed here, confirmed with an actual case: an LMS
        // tournament created for GW6 (weeks in the future) was still
        // set status='live' immediately, same as every other football
        // type - only Stock Market ever got a genuine upcoming/
        // registering phase. Now checks the real shared gameweek clock:
        // if the tournament's own start gameweek hasn't arrived yet, it
        // starts 'upcoming' like Stock Market does, and gets promoted to
        // 'live' automatically once that gameweek actually begins (same
        // promoteIfDeadlinePassed-style mechanism already used for
        // Darts/Champions League). A tournament created for the current
        // gameweek still starts 'live' immediately, exactly as before.
        //
        // Real gap also found and fixed here, checked specifically
        // because it was never actually tested: Champions League has no
        // dedicated creation action of its own (unlike Darts, which
        // always hardcodes 'upcoming') - it goes through this exact
        // generic path, which was defaulting it straight to 'live' no
        // matter how far in the future its real closes_at deadline was.
        // Uses the same closes_at-deadline pattern already proven for
        // Darts/Champions League's own promoteIfDeadlinePassed, since CL
        // runs on matchdays with real kickoff times, not the shared
        // gameweek clock predictions/lms/fantasy use.
        const effectiveClosesAt = closes_at || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

        let initialStatus = schemaName === 'stockmarket' ? 'upcoming' : 'live';
        if (schemaName === 'predictions' || schemaName === 'lms' || schemaName === 'fantasy') {
          const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
          const currentGw = clock ? clock.current_gameweek : null;
          if (currentGw !== null && gameweek > currentGw) {
            initialStatus = 'upcoming';
          }
        } else if (schemaName === 'champions_league') {
          if (new Date(effectiveClosesAt).getTime() > Date.now()) {
            initialStatus = 'upcoming';
          }
        }

        const insertPayload = {
          name,
          entry_fee: entryFeePence,
          gameweek,
          end_gameweek: end_gameweek || gameweek,
          max_entries: max_entries || 100,
          current_entries: 0,
          status: initialStatus,
          closes_at: effectiveClosesAt,
          payment_due_date: payment_due_date || null
        };
        if (schemaName !== 'stockmarket') {
          insertPayload.prize_pool = prizePoolPence;
          insertPayload.top_prize = prizePoolPence;
        }
        // Real users can join and draft a genuinely real tournament, but
        // their wallets are never charged - entry_fee itself stays fully
        // real and untouched (Stock Market derives each player's starting
        // value directly from it), so the draft mechanic still behaves
        // exactly as it will for real. Confirmed only stockmarket has
        // this column, matching how prize_pool is already handled above.
        if (schemaName === 'stockmarket' && req.body.is_test === true) {
          insertPayload.is_test = true;
        }
        // fantasy-manager.js specifically filters for format='fantasy_squad'
        // to find its live tournament — the column's default ('predictions',
        // a copy-paste leftover from the schema being cloned) silently
        // meant Fantasy tournaments were invisible to their own page.
        if (schemaName === 'fantasy') {
          insertPayload.format = 'fantasy_squad';
        }

        const { data, error } = await supabaseAdmin
          .schema(schemaName).from('tournaments')
          .insert(insertPayload)
          .select()
          .single();

        if (error) {
          console.error('Create tournament error:', error);
          return res.status(500).json({ 
            error: 'Failed to create tournament', 
            details: error.message,
            code: error.code,
            hint: error.hint
          });
        }

        return res.status(201).json({
          message: 'Tournament created successfully',
          tournament: data
        });
      }

      // ADMIN: broadcast a message to every user (shows in the notification bell)
      // Admin — Payments & Bookkeeping: record a real-world payment
      // received from a user (cash, bank transfer, whatever — happens
      // entirely outside this app). Just writes a negative ledger entry
      // that reduces what they owe; never touches real money itself.
      // Admin — Payments & Bookkeeping: tick/untick a user as verified,
      // a manual trust flag (e.g. has paid on time before).
      if (action === 'admin_set_verified') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { user_id: targetUserId, verified } = req.body;
        if (!targetUserId || typeof verified !== 'boolean') {
          return res.status(400).json({ error: 'user_id and verified (true/false) are required' });
        }

        const { error: vErr } = await supabaseAdmin
          .from('users')
          .update({ is_verified: verified })
          .eq('id', targetUserId);
        if (vErr) return res.status(500).json({ error: 'Failed to update verified status', details: vErr.message });

        return res.status(200).json({ success: true, user_id: targetUserId, is_verified: verified });
      }

      if (action === 'admin_record_payment') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { user_id: targetUserId, amount: paymentAmount } = req.body;
        if (!targetUserId || !paymentAmount || paymentAmount <= 0) {
          return res.status(400).json({ error: 'user_id and a positive amount (in pence) are required' });
        }

        const { data: txRow, error: txError } = await supabaseAdmin
          .from('wallet_transactions')
          .insert({
            user_id: targetUserId,
            type: 'payment',
            amount: -Math.abs(paymentAmount),
            description: `Payment received — £${(paymentAmount / 100).toFixed(2)}`,
            created_by: user.id
          })
          .select()
          .single();

        if (txError) return res.status(500).json({ error: 'Failed to record payment', details: txError.message });

        return res.status(200).json({ success: true, transaction: txRow });
      }

      // Admin — Payments & Bookkeeping, per-tournament: which of this
      // user's tournament entries are still unpaid right now. "Current"
      // deliberately means "still has a balance", not "still live" -
      // over a full season there will be many finished tournaments, and
      // someone who never paid for one of those still genuinely owes for
      // it, so it stays on this list until it's actually settled.
      //
      // Real complication handled here: payments recorded before this
      // per-tournament system existed are a single lump sum with no
      // tournament attached at all (tournament_id is null - a real,
      // confirmed case: 3 users had already paid this way). Those old
      // payments are treated as unallocated credit and applied FIFO
      // (oldest entry first) against whichever entries aren't already
      // covered by a real per-tournament payment - so someone who paid
      // £30 under the old system still shows as covered for their oldest
      // £30 of real entry fees, without needing to rewrite any history.
      // Admin — Payments & Bookkeeping, the main "quick look" view: every
      // tournament with a list of just the users who still owe for it.
      // Reuses the exact same per-user dues calculation as the detailed
      // checkbox recorder below (same is_test handling, same legacy
      // credit reconciliation) - just re-grouped by tournament instead
      // of by user, since "which tournaments have people still owing"
      // is the everyday question, and "here's one user's full picture"
      // is the occasional detailed one.
      if (action === 'admin_get_tournament_dues_overview') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const userIdSet = new Set();
        for (const schema of PAYMENT_SCHEMAS) {
          const { data: entries } = await supabaseAdmin.schema(schema).from('tournament_entries').select('user_id');
          (entries || []).forEach(e => userIdSet.add(e.user_id));
        }
        const userIds = [...userIdSet];

        const { data: allUsers } = await usersByIds(supabaseAdmin, userIds, 'id, username, display_name');
        const nameById = {};
        (allUsers || []).forEach(u => { nameById[u.id] = u.display_name || u.username; });

        let duesByUser;
        try {
          duesByUser = await computeTournamentDuesForUsers(supabaseAdmin, userIds);
        } catch (err) {
          console.error('admin_get_tournament_dues_overview error:', err);
          return res.status(500).json({ error: 'Could not load dues: ' + err.message });
        }
        const byTournament = {};
        for (const uid of userIds) {
          const dues = duesByUser[uid] || [];
          dues.forEach(d => {
            if (d.covered) return; // only interested in who still owes
            const key = `${d.tournament_type}:${d.tournament_id}`;
            if (!byTournament[key]) {
              byTournament[key] = {
                tournament_type: d.tournament_type,
                tournament_id: d.tournament_id,
                tournament_name: d.tournament_name,
                tournament_status: d.tournament_status,
                owing: []
              };
            }
            byTournament[key].owing.push({
              user_id: uid,
              username: nameById[uid] || 'Unknown user',
              outstanding: d.outstanding
            });
          });
        }

        // Live tournaments first (the ones actually being played right
        // now), then by however much is outstanding - the tournaments
        // needing the most chasing float to the top within each group.
        const overview = Object.values(byTournament)
          .map(t => ({ ...t, owing: t.owing.sort((a, b) => b.outstanding - a.outstanding), total_outstanding: t.owing.reduce((s, o) => s + o.outstanding, 0) }))
          .sort((a, b) => {
            if (a.tournament_status === 'live' && b.tournament_status !== 'live') return -1;
            if (a.tournament_status !== 'live' && b.tournament_status === 'live') return 1;
            return b.total_outstanding - a.total_outstanding;
          });

        return res.status(200).json({ overview });
      }

      // Admin — Payments & Bookkeeping, per-tournament: which of this
      // user's tournament entries are still unpaid right now.
      if (action === 'admin_get_user_dues') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { user_id: targetUserId } = req.body;
        if (!targetUserId) return res.status(400).json({ error: 'user_id is required' });

        const dues = await computeUserTournamentDues(supabaseAdmin, targetUserId);
        return res.status(200).json({ dues });
      }

      // Admin — Payments & Bookkeeping: record one real-world payment
      // (e.g. a single £20 bank transfer) that covers one or more
      // specific tournaments at once, ticked as checkboxes on the admin
      // side. Writes one wallet_transactions row per tournament covered,
      // each for that tournament's exact fee (never a guessed split),
      // all sharing one payment_batch_id so they're still recognisable
      // as one real payment when looking at the history afterward.
      if (action === 'admin_record_tournament_payment') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { user_id: targetUserId, allocations, total_amount } = req.body;
        if (!targetUserId || !Array.isArray(allocations) || allocations.length === 0) {
          return res.status(400).json({ error: 'user_id and at least one tournament allocation are required' });
        }

        const dues = await computeUserTournamentDues(supabaseAdmin, targetUserId);

        const rows = [];
        let computedTotal = 0;
        for (const alloc of allocations) {
          const match = dues.find(d => d.tournament_id === alloc.tournament_id && d.tournament_type === alloc.tournament_type);
          if (!match) return res.status(400).json({ error: 'One of the selected tournaments no longer matches a real entry for this user — refresh and try again.' });
          if (match.covered) return res.status(400).json({ error: `${match.tournament_name} is already paid for — refresh to see the current status.` });
          computedTotal += match.outstanding;
          rows.push({ match, amount: match.outstanding });
        }

        if (typeof total_amount === 'number' && total_amount !== computedTotal) {
          return res.status(400).json({
            error: `The selected tournaments add up to £${(computedTotal / 100).toFixed(2)}, but £${(total_amount / 100).toFixed(2)} was entered. Adjust the amount or the tournaments selected.`
          });
        }

        const batchId = require('crypto').randomUUID();
        const insertRows = rows.map(({ match, amount }) => ({
          user_id: targetUserId,
          type: 'payment',
          amount: -Math.abs(amount),
          tournament_type: match.tournament_type,
          tournament_id: match.tournament_id,
          description: `Payment received — £${(amount / 100).toFixed(2)} for ${match.tournament_name}`,
          created_by: user.id,
          payment_batch_id: batchId
        }));

        const { error: insErr } = await supabaseAdmin.from('wallet_transactions').insert(insertRows);
        if (insErr) return res.status(500).json({ error: 'Failed to record payment', details: insErr.message });

        return res.status(200).json({ success: true, recorded: insertRows.length, total: computedTotal, batch_id: batchId });
      }

      if (action === 'admin_broadcast') {
        const { data: caller, error: callerError } = await supabaseAdmin
          .from('users').select('is_admin').eq('id', user.id).maybeSingle();

        if (callerError || !caller || !caller.is_admin) {
          return res.status(403).json({ error: 'Admin access required' });
        }

        const { message, severity } = req.body;
        if (!message || !message.trim()) {
          return res.status(400).json({ error: 'message is required' });
        }

        const { data: created, error: createError } = await supabaseAdmin
          .from('admin_messages')
          .insert({ message: message.trim(), severity: severity || 'info', created_by: user.id })
          .select()
          .single();

        if (createError) {
          return res.status(500).json({ error: 'Failed to create message', details: createError.message });
        }

        return res.status(201).json({ success: true, message: created });
      }

      // ADMIN: deactivate a previously broadcast message
      if (action === 'admin_broadcast_deactivate') {
        const { data: caller, error: callerError } = await supabaseAdmin
          .from('users').select('is_admin').eq('id', user.id).maybeSingle();

        if (callerError || !caller || !caller.is_admin) {
          return res.status(403).json({ error: 'Admin access required' });
        }

        const { message_id } = req.body;
        if (!message_id) {
          return res.status(400).json({ error: 'message_id is required' });
        }

        const { error: updateError } = await supabaseAdmin
          .from('admin_messages')
          .update({ active: false })
          .eq('id', message_id);

        if (updateError) {
          return res.status(500).json({ error: 'Failed to deactivate message', details: updateError.message });
        }

        return res.status(200).json({ success: true });
      }

      // ADMIN: dismiss one or more issues from the event-log banner once
      // they've been reviewed. Doesn't delete the record — it stays in
      // platform_event_log permanently for later digging — just stops it
      // showing as "needs attention".
      if (action === 'event_log_acknowledge') {
        const { data: elaCaller } = await supabaseAdmin
          .from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!elaCaller || !elaCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { event_ids } = req.body;
        if (!Array.isArray(event_ids) || event_ids.length === 0) {
          return res.status(400).json({ error: 'event_ids (array) is required' });
        }

        const { error: ackErr } = await supabaseAdmin
          .from('platform_event_log')
          .update({ acknowledged: true })
          .in('id', event_ids);
        if (ackErr) return res.status(500).json({ error: ackErr.message });

        return res.status(200).json({ success: true, acknowledged: event_ids.length });
      }


      // ADMIN: sync REAL historical per-gameweek player stats from FPL's
      // live feed into the local master table. This is genuine past data
      // — not invented — so rewinding the master clock to GW1 and
      // advancing week by week plays through an actual real season for
      // testing every tournament type consistently, Stock Market included.
      if (action === 'sync_historical_gameweek_stats') {
        const { data: caller, error: callerError } = await supabaseAdmin
          .from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (callerError || !caller || !caller.is_admin) {
          return res.status(403).json({ error: 'Admin access required' });
        }

        const syncGw = req.body.gameweek;
        if (!syncGw) return res.status(400).json({ error: 'gameweek is required' });

        const result = await syncGameweekStatsFromFPL(masterDb, syncGw, false);
        return res.status(result.status).json(result.body);
      }

      // Same sync as above, but safe for ANY logged-in user (no admin
      // check) and figures out which gameweek to sync itself from
      // master_clock — this is what live-poll.js calls automatically
      // every 2 minutes, the same way it already calls /api/sync-players.
      // FPL's own "not played yet" response is harmless here; it just
      // means there's nothing new yet, same as any other poll tick.
      if (action === 'sync_current_gameweek_stats') {
        const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
        const currentGw = clock ? clock.current_gameweek : null;
        if (!currentGw) return res.status(200).json({ skipped: true, reason: 'master clock not set' });

        const result = await syncGameweekStatsFromFPL(masterDb, currentGw, true);
        return res.status(result.status).json(result.body);
      }

      // Real gap fixed here: the draft-to-live transition only ever lived
      // inside the Stock Market page's own data-loading code, so it only
      // fired when someone specifically visited that page. Confirmed as
      // a real, live problem - a real match kicked off, but nobody
      // happened to load that specific page for a while, so the
      // tournament sat stuck in drafting despite the deadline genuinely
      // passing. This wires the same, already-correct check into the
      // background poll directly, so it fires automatically on any page.
      if (action === 'stockmarket_check_deadline') {
        const { data: smTournament } = await supabaseAdmin
          .schema('stockmarket').from('tournaments').select('id').eq('status', 'upcoming').or('is_test.is.null,is_test.eq.false').limit(1).maybeSingle();
        if (!smTournament) return res.status(200).json({ success: true, message: 'No upcoming Stock Market tournament to check.' });

        const lockStatus = await getStockMarketLockStatus(masterDb, supabaseAdmin, smTournament.id);
        return res.status(200).json({ success: true, ...lockStatus });
      }

      // ADMIN TEST TOOL: generates believable fake match results AND
      // player stats for a real gameweek's real fixtures, in one action.
      // Unlike the old approach (relabeling real historical data onto
      // fake gameweek numbers), this uses the REAL fixtures already
      // sitting in `matches` for whichever real gameweek is picked, and
      // fabricates a result + stats consistent with each other — a
      // player's clean_sheets/goals_conceded always matches what their
      // own team's fake scoreline says, same as it would for real data.
      if (action === 'generate_test_gameweek_data') {
        const { data: genCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!genCaller || !genCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const testGw = parseInt(req.body.gameweek);
        if (!testGw || testGw < 1 || testGw > 38) {
          return res.status(400).json({ error: 'A real gameweek (1-38) is required' });
        }

        const result = await generateTestGameweekData(masterDb, testGw, supabaseAdmin);
        return res.status(result.status).json(result.body);
      }

      // Seed a whole range of gameweeks with realistic results + player
      // stats, WITHOUT marking any of them finished — matches stay
      // 'upcoming', ready for the "Mark Games Finished" checkbox tool to
      // flip individually later. This is the one-time bulk seed for a
      // full test season; the checkbox tool is what actually progresses
      // things from there.
      if (action === 'seed_gameweek_range') {
        const { data: seedCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!seedCaller || !seedCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const fromGw = parseInt(req.body.from_gw);
        const toGw = parseInt(req.body.to_gw);
        if (!fromGw || !toGw || fromGw < 1 || toGw > 38 || toGw < fromGw) {
          return res.status(400).json({ error: 'from_gw and to_gw (1-38, from_gw <= to_gw) are required' });
        }
        if (toGw - fromGw > 15) {
          return res.status(400).json({ error: 'Max 15 gameweeks at once — run it again for the rest' });
        }

        const results = {};
        for (let gw = fromGw; gw <= toGw; gw++) {
          const r = await generateTestGameweekData(masterDb, gw, supabaseAdmin, false);
          results[gw] = { status: r.status, ...r.body };
        }
        return res.status(200).json({ success: true, seeded: results });
      }

      // Wipes every row in every table a tournament type uses. Delete-only
      // — deliberately doesn't recreate a fresh tournament afterward, so
      // you use the normal Launch Tournament flow for that type once
      // you're ready, rather than this guessing at the right defaults.
      // The full clean-slate reset — everything, both databases, in one
      // action. Matches exactly the manual SQL reset used throughout this
      // session's testing, now available as a real button instead of
      // needing hand-run SQL every time. Requires typing the exact
      // confirmation phrase, since this is genuinely irreversible and
      // touches literally every table the platform uses.
      // ---- Forum ----
      // Admin-chosen card backgrounds: one of the site's own pictures
      // (assets/...) or an https link (e.g. an uploaded one). Anything else
      // is refused, so nothing odd can end up inside the page's styling.
      const forumCleanBg = (v) => {
        if (v === null || v === '') return null;
        if (typeof v !== 'string' || v.length > 500) return undefined;
        if (/^assets\/[A-Za-z0-9._ -]+\.(jpg|jpeg|png|webp)$/i.test(v)) return v;
        if (/^https:\/\/[A-Za-z0-9._~:\/?#@!$&+,;=%-]+$/.test(v)) return v;
        return undefined;
      };
      const forumIsAdmin = async () => {
        const { data: c } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        return !!(c && c.is_admin);
      };

      // Everything the forum home page needs in one call: sections with
      // counts, the latest discussions, featured (admin background) posts.
      if (action === 'forum_get_home') {
        const { data: categories, error: catErr } = await supabaseAdmin.from('forum_categories').select('*').order('sort_order');
        if (catErr) return res.status(500).json({ error: catErr.message });
        const { data: allThreads } = await supabaseAdmin.from('forum_threads')
          .select('id, category_id, user_id, title, pinned, locked, reply_count, last_reply_at, created_at, bg_image')
          .order('last_reply_at', { ascending: false }).limit(1000);
        const threads = allThreads || [];
        const countBy = {}, postsBy = {}, lastBy = {};
        threads.forEach(t => {
          countBy[t.category_id] = (countBy[t.category_id] || 0) + 1;
          postsBy[t.category_id] = (postsBy[t.category_id] || 0) + 1 + (t.reply_count || 0);
          if (!lastBy[t.category_id] || t.last_reply_at > lastBy[t.category_id]) lastBy[t.category_id] = t.last_reply_at;
        });
        const latest = threads.slice(0, 8);
        const featured = threads.filter(t => t.bg_image).sort((a, b) => (b.pinned - a.pinned) || (b.created_at > a.created_at ? 1 : -1)).slice(0, 4);
        const ids = [...new Set([...latest, ...featured].map(t => t.user_id))];
        const { data: authors } = ids.length ? await usersByIds(supabaseAdmin, ids, 'id, display_name, username, avatar_url') : { data: [] };
        const au = {}; (authors || []).forEach(u => { au[u.id] = u; });
        const withAuthor = t => ({ ...t, author_name: au[t.user_id] ? (au[t.user_id].display_name || au[t.user_id].username) : 'Unknown', author_avatar: au[t.user_id] ? au[t.user_id].avatar_url || null : null });
        const members = new Set(threads.map(t => t.user_id)).size;
        return res.status(200).json({
          categories: categories.map(c => ({ ...c, thread_count: countBy[c.id] || 0, post_count: postsBy[c.id] || 0, last_activity_at: lastBy[c.id] || null })),
          latest: latest.map(withAuthor), featured: featured.map(withAuthor),
          totals: { threads: threads.length, posts: threads.reduce((n, t) => n + 1 + (t.reply_count || 0), 0), members },
          me: { id: user.id, is_admin: await forumIsAdmin() }
        });
      }

      // Admin: upload a background picture for a post card.
      if (action === 'forum_upload_bg') {
        if (!(await forumIsAdmin())) return res.status(403).json({ error: 'Admin access required' });
        const { image_base64, file_ext } = req.body;
        if (!image_base64) return res.status(400).json({ error: 'image_base64 is required' });
        const ext = ((file_ext || 'jpg').replace(/[^a-z0-9]/gi, '').toLowerCase()) || 'jpg';
        if (!['jpg', 'jpeg', 'png', 'webp'].includes(ext)) return res.status(400).json({ error: 'Use a JPG, PNG or WebP image' });
        const buffer = Buffer.from(image_base64, 'base64');
        if (buffer.length > 3 * 1024 * 1024) return res.status(400).json({ error: 'Image too large (3MB max)' });
        const path = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const { error: upErr } = await supabaseAdmin.storage.from('forum-backgrounds')
          .upload(path, buffer, { contentType: `image/${ext === 'jpg' ? 'jpeg' : ext}`, upsert: false });
        if (upErr) return res.status(500).json({ error: 'Upload failed', detail: upErr.message });
        const { data: urlData } = supabaseAdmin.storage.from('forum-backgrounds').getPublicUrl(path);
        return res.status(200).json({ ok: true, url: urlData.publicUrl });
      }

      if (action === 'forum_get_categories') {
        const { data: categories, error: catErr } = await supabaseAdmin
          .from('forum_categories').select('*').order('sort_order');
        if (catErr) return res.status(500).json({ error: catErr.message });

        const { data: threadCounts } = await supabaseAdmin
          .from('forum_threads').select('category_id, reply_count, last_reply_at');
        const countByCategory = {}, postsByCategory = {}, lastByCategory = {};
        (threadCounts || []).forEach(t => {
          countByCategory[t.category_id] = (countByCategory[t.category_id] || 0) + 1;
          postsByCategory[t.category_id] = (postsByCategory[t.category_id] || 0) + 1 + (t.reply_count || 0);
          if (!lastByCategory[t.category_id] || t.last_reply_at > lastByCategory[t.category_id]) lastByCategory[t.category_id] = t.last_reply_at;
        });

        return res.status(200).json({
          categories: categories.map(c => ({ ...c, thread_count: countByCategory[c.id] || 0, post_count: postsByCategory[c.id] || 0, last_activity_at: lastByCategory[c.id] || null }))
        });
      }

      if (action === 'forum_get_threads') {
        const { category_slug } = req.body;
        if (!category_slug) return res.status(400).json({ error: 'category_slug is required' });

        const { data: category, error: catErr } = await supabaseAdmin
          .from('forum_categories').select('*').eq('slug', category_slug).maybeSingle();
        if (catErr) return res.status(500).json({ error: catErr.message });
        if (!category) return res.status(404).json({ error: 'Category not found' });

        const { data: threads, error: threadErr } = await supabaseAdmin
          .from('forum_threads').select('*')
          .eq('category_id', category.id)
          .order('pinned', { ascending: false })
          .order('last_reply_at', { ascending: false });
        if (threadErr) return res.status(500).json({ error: threadErr.message });

        const userIds = [...new Set(threads.map(t => t.user_id))];
        const { data: authors } = userIds.length > 0
          ? await usersByIds(supabaseAdmin, userIds, 'id, display_name, username, avatar_url')
          : { data: [] };
        const nameByUser = {}, avatarByUser = {};
        (authors || []).forEach(u => { nameByUser[u.id] = u.display_name || u.username; avatarByUser[u.id] = u.avatar_url || null; });

        const { data: parentCat } = category.parent_id ? await supabaseAdmin.from('forum_categories').select('*').eq('id', category.parent_id).maybeSingle() : { data: null };
        return res.status(200).json({
          category, parent: parentCat || null, me: { id: user.id, is_admin: await forumIsAdmin() },
          threads: threads.map(t => ({ ...t, author_name: nameByUser[t.user_id] || 'Unknown', author_avatar: avatarByUser[t.user_id] || null }))
        });
      }

      if (action === 'forum_get_thread') {
        const { thread_id } = req.body;
        if (!thread_id) return res.status(400).json({ error: 'thread_id is required' });

        const { data: thread, error: threadErr } = await supabaseAdmin
          .from('forum_threads').select('*').eq('id', thread_id).maybeSingle();
        if (threadErr) return res.status(500).json({ error: threadErr.message });
        if (!thread) return res.status(404).json({ error: 'Thread not found' });

        const { data: posts, error: postsErr } = await supabaseAdmin
          .from('forum_posts').select('*').eq('thread_id', thread_id).order('created_at', { ascending: true });
        if (postsErr) return res.status(500).json({ error: postsErr.message });

        const userIds = [...new Set([thread.user_id, ...posts.map(p => p.user_id)])];
        const { data: authors } = await usersByIds(supabaseAdmin, userIds, 'id, display_name, username, avatar_url');
        const nameByUser = {}, avatarByUser = {};
        (authors || []).forEach(u => { nameByUser[u.id] = u.display_name || u.username; avatarByUser[u.id] = u.avatar_url || null; });
        const { data: tCat } = await supabaseAdmin.from('forum_categories').select('*').eq('id', thread.category_id).maybeSingle();
        const { data: tParent } = tCat && tCat.parent_id ? await supabaseAdmin.from('forum_categories').select('*').eq('id', tCat.parent_id).maybeSingle() : { data: null };
        const { data: me } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();

        return res.status(200).json({
          thread: { ...thread, author_name: nameByUser[thread.user_id] || 'Unknown', author_avatar: avatarByUser[thread.user_id] || null },
          category: tCat || null, parent: tParent || null,
          me: { id: user.id, is_admin: !!(me && me.is_admin) },
          posts: posts.map(p => ({ ...p, author_name: nameByUser[p.user_id] || 'Unknown', author_avatar: avatarByUser[p.user_id] || null }))
        });
      }

      if (action === 'forum_create_thread') {
        const { category_id, title, content } = req.body;
        if (!category_id || !title?.trim() || !content?.trim()) {
          return res.status(400).json({ error: 'category_id, title, and content are all required' });
        }
        if (title.length > 200) return res.status(400).json({ error: 'Title is too long (max 200 characters)' });
        if (content.length > 5000) return res.status(400).json({ error: 'Post is too long (max 5000 characters)' });
        const { data: targetCat } = await supabaseAdmin.from('forum_categories').select('id, parent_id').eq('id', category_id).maybeSingle();
        if (!targetCat) return res.status(404).json({ error: 'Category not found' });
        if (!targetCat.parent_id) return res.status(400).json({ error: 'Choose Live or Past to post in' });

        let bgImage = null;
        if (req.body.bg_image) {
          if (!(await forumIsAdmin())) return res.status(403).json({ error: 'Only admins can add a card background' });
          bgImage = forumCleanBg(req.body.bg_image);
          if (bgImage === undefined) return res.status(400).json({ error: 'That background image link is not allowed' });
        }
        const { data: thread, error: threadErr } = await supabaseAdmin
          .from('forum_threads')
          .insert({ category_id, user_id: user.id, title: title.trim(), bg_image: bgImage })
          .select().single();
        if (threadErr) return res.status(500).json({ error: threadErr.message });

        const { error: postErr } = await supabaseAdmin
          .from('forum_posts')
          .insert({ thread_id: thread.id, user_id: user.id, content: content.trim() });
        if (postErr) return res.status(500).json({ error: postErr.message });

        return res.status(200).json({ success: true, thread_id: thread.id });
      }

      if (action === 'forum_create_reply') {
        const { thread_id, content } = req.body;
        if (!thread_id || !content?.trim()) return res.status(400).json({ error: 'thread_id and content are required' });
        if (content.length > 5000) return res.status(400).json({ error: 'Reply is too long (max 5000 characters)' });

        const { data: thread, error: threadErr } = await supabaseAdmin
          .from('forum_threads').select('locked').eq('id', thread_id).maybeSingle();
        if (threadErr) return res.status(500).json({ error: threadErr.message });
        if (!thread) return res.status(404).json({ error: 'Thread not found' });
        if (thread.locked) return res.status(403).json({ error: 'This thread is locked' });

        const { error: postErr } = await supabaseAdmin
          .from('forum_posts')
          .insert({ thread_id, user_id: user.id, content: content.trim() });
        if (postErr) return res.status(500).json({ error: postErr.message });

        // Atomic increment via a direct SQL expression rather than a
        // read-then-write, so two simultaneous replies can't clobber
        // each other's reply_count update.
        const { error: updateErr } = await supabaseAdmin.rpc('forum_bump_thread_reply', { p_thread_id: thread_id });
        if (updateErr) console.error('forum_bump_thread_reply error:', updateErr.message);

        return res.status(200).json({ success: true });
      }

      if (action === 'forum_delete_post') {
        const { post_id } = req.body;
        if (!post_id) return res.status(400).json({ error: 'post_id is required' });

        const { data: post, error: postErr } = await supabaseAdmin
          .from('forum_posts').select('user_id, thread_id').eq('id', post_id).maybeSingle();
        if (postErr) return res.status(500).json({ error: postErr.message });
        if (!post) return res.status(404).json({ error: 'Post not found' });

        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        const isOwner = post.user_id === user.id;
        const isAdmin = caller?.is_admin;
        if (!isOwner && !isAdmin) return res.status(403).json({ error: 'You can only delete your own posts' });

        // Deleting the opening post removes the whole thread; deleting a
        // reply just removes that reply and lowers the reply count.
        const { data: firstPost } = await supabaseAdmin.from('forum_posts').select('id').eq('thread_id', post.thread_id)
          .order('created_at', { ascending: true }).limit(1).maybeSingle();
        if (firstPost && firstPost.id === post_id) {
          const { error: thDelErr } = await supabaseAdmin.from('forum_threads').delete().eq('id', post.thread_id);
          if (thDelErr) return res.status(500).json({ error: thDelErr.message });
          return res.status(200).json({ success: true, thread_deleted: true });
        }

        const { error: delErr } = await supabaseAdmin.from('forum_posts').delete().eq('id', post_id);
        if (delErr) return res.status(500).json({ error: delErr.message });
        const { data: th } = await supabaseAdmin.from('forum_threads').select('reply_count').eq('id', post.thread_id).maybeSingle();
        if (th) await supabaseAdmin.from('forum_threads').update({ reply_count: Math.max(0, (th.reply_count || 0) - 1) }).eq('id', post.thread_id);

        return res.status(200).json({ success: true });
      }

      if (action === 'forum_admin_moderate_thread') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { thread_id, pinned, locked, delete: shouldDelete } = req.body;
        if (!thread_id) return res.status(400).json({ error: 'thread_id is required' });

        if (shouldDelete) {
          const { error: delErr } = await supabaseAdmin.from('forum_threads').delete().eq('id', thread_id);
          if (delErr) return res.status(500).json({ error: delErr.message });
          return res.status(200).json({ success: true, deleted: true });
        }

        const updates = {};
        if (typeof pinned === 'boolean') updates.pinned = pinned;
        if (typeof locked === 'boolean') updates.locked = locked;
        if (Object.prototype.hasOwnProperty.call(req.body, 'bg_image')) {
          const bg = forumCleanBg(req.body.bg_image);
          if (bg === undefined) return res.status(400).json({ error: 'That background image link is not allowed' });
          updates.bg_image = bg;
        }
        if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'Nothing to update' });

        const { error: updateErr } = await supabaseAdmin.from('forum_threads').update(updates).eq('id', thread_id);
        if (updateErr) return res.status(500).json({ error: updateErr.message });

        return res.status(200).json({ success: true });
      }

      // ---- Admin: User Management (remove a user from a tournament) ----
      // ---- Darts bracket pool ----
      // ---- Darts bracket pool ----
      if (action === 'darts_admin_create_tournament') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { name, description, entry_fee, closes_at, payment_due_date: dartsDue, bracket_type: dartsFormat, round_formats: dartsRoundFormats } = req.body;
        if (!name?.trim() || !closes_at) return res.status(400).json({ error: 'name and closes_at are required' });
        const isGrandSlam = dartsFormat === 'grand_slam';

        try {
          // Grand Slam: legs, not sets. "First to" legs per stage: groups
          // first to 5, Round Two first to 10, then the Quarter-Finals,
          // Semi-Finals and Final (defaults 16 = best of 31).
          let roundFormats = null;
          if (isGrandSlam) {
            roundFormats = { group: DARTS_GS_GROUP_FIRST_TO, 2: 10 };
            [3, 4, 5].forEach(r => {
              const n = parseInt(dartsRoundFormats && (dartsRoundFormats[r] ?? dartsRoundFormats[String(r)]), 10);
              roundFormats[r] = n >= 1 && n <= 30 ? n : 16;
            });
          }
          const { data: tournament, error: tourErr } = await supabaseAdmin
            .schema('darts').from('tournaments')
            .insert({ name: name.trim(), description: description?.trim() || null, entry_fee: Math.round((entry_fee || 0) * 100), closes_at, payment_due_date: dartsDue || null, status: 'upcoming',
              ...(isGrandSlam ? { bracket_type: 'grand_slam', total_players: 48, round_formats: roundFormats, hero_image: 'assets/darts-grand-slam.jpg' } : {}) })
            .select().single();
          if (tourErr) return res.status(500).json({ error: tourErr.message });

          // Grand Slam of Darts: 48 players in 16 groups of three (A-P).
          // Each player plays the other two once; only the group winner
          // goes through to Round Two (8 matches: Winner A v Winner B,
          // C v D ...), then Quarter-Finals, Semi-Finals and the Final.
          // Players start as placeholders (renamed when the draw is made),
          // so the three group fixtures can be built straight away.
          if (isGrandSlam) {
            const GROUPS = 'ABCDEFGHIJKLMNOP'.split('');
            const gsPlayers = [];
            GROUPS.forEach((g, gi) => {
              for (let k = 1; k <= 3; k++) {
                gsPlayers.push({ tournament_id: tournament.id, name: `Group ${g} - Player ${k}`, group_letter: g,
                  is_seeded: k === 1, seed: k === 1 ? gi + 1 : null, is_placeholder: true });
              }
            });
            const { data: gpRows, error: gpErr } = await supabaseAdmin.schema('darts').from('players').insert(gsPlayers).select('id, name, group_letter');
            if (gpErr) return res.status(500).json({ error: gpErr.message });
            const slot = {};
            (gpRows || []).forEach(p => { slot[p.name] = p.id; });
            const groupMatchRows = [];
            GROUPS.forEach(g => {
              const pl = k => slot[`Group ${g} - Player ${k}`];
              // 1: seed v 3rd player (Saturday) · 2: 2nd player v seed · 3: 2nd player v 3rd player
              [[pl(1), pl(3)], [pl(2), pl(1)], [pl(2), pl(3)]].forEach(([a, b], i) => {
                groupMatchRows.push({ tournament_id: tournament.id, group_letter: g, match_no: i + 1, player1_id: a, player2_id: b, status: 'upcoming' });
              });
            });
            const { error: gmxErr } = await supabaseAdmin.schema('darts').from('group_matches').insert(groupMatchRows);
            if (gmxErr) return res.status(500).json({ error: gmxErr.message });
            const gsMatches = [];
            DARTS_GS_KO_ROUNDS.forEach(round => {
              for (let i = 1; i <= DARTS_GS_KO_MATCHES[round]; i++) gsMatches.push({ tournament_id: tournament.id, round, match_number: i });
            });
            const { error: gmErr } = await supabaseAdmin.schema('darts').from('matches').insert(gsMatches);
            if (gmErr) return res.status(500).json({ error: gmErr.message });
            return res.status(200).json({ success: true, tournament_id: tournament.id });
          }

          // Same 32-placeholder-player, 31-match bracket structure built
          // manually for the World Grand Prix — automated here so every
          // future darts tournament gets it without needing raw SQL.
          const seedRows = Array.from({ length: 16 }, (_, i) => ({ tournament_id: tournament.id, name: `Seed ${i + 1}`, seed: i + 1, is_seeded: true, is_placeholder: true }));
          const { data: seedPlayers, error: seedErr } = await supabaseAdmin.schema('darts').from('players').insert(seedRows).select();
          if (seedErr) return res.status(500).json({ error: seedErr.message });

          const qualRows = Array.from({ length: 16 }, (_, i) => ({ tournament_id: tournament.id, name: `Qualifier ${i + 1}`, is_seeded: false, is_placeholder: true }));
          const { data: qualPlayers, error: qualErr } = await supabaseAdmin.schema('darts').from('players').insert(qualRows).select();
          if (qualErr) return res.status(500).json({ error: qualErr.message });

          const seedById = {}; seedPlayers.forEach(p => { seedById[p.seed] = p.id; });
          const qualByIndex = qualPlayers.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

          // Round 1 is laid out in real bracket order, not seed order:
          // winners of matches 1+2 meet in round 2 match 1, 3+4 in match 2,
          // and so on, so seeds 1 and 2 can only meet in the final (this
          // year's Grand Prix had to be renumbered by hand because round 1
          // was numbered 1,2,3... by seed). Seed N always plays Qualifier N.
          const BRACKET_SEED_ORDER = [1, 16, 8, 9, 4, 13, 5, 12, 2, 15, 7, 10, 3, 14, 6, 11];
          const round1Rows = BRACKET_SEED_ORDER.map((seed, i) => ({
            tournament_id: tournament.id, round: 1, match_number: i + 1,
            player1_id: seedById[seed], player2_id: qualByIndex[seed - 1].id
          }));
          const laterRows = [
            ...Array.from({ length: 8 }, (_, i) => ({ tournament_id: tournament.id, round: 2, match_number: i + 1 })),
            ...Array.from({ length: 4 }, (_, i) => ({ tournament_id: tournament.id, round: 3, match_number: i + 1 })),
            ...Array.from({ length: 2 }, (_, i) => ({ tournament_id: tournament.id, round: 4, match_number: i + 1 })),
            { tournament_id: tournament.id, round: 5, match_number: 1 },
          ];
          const { error: matchErr } = await supabaseAdmin.schema('darts').from('matches').insert([...round1Rows, ...laterRows]);
          if (matchErr) return res.status(500).json({ error: matchErr.message });

          return res.status(200).json({ success: true, tournament_id: tournament.id });
        } catch (err) {
          console.error('darts_admin_create_tournament error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'darts_get_bracket') {
        const { tournament_id } = req.body;
        if (!tournament_id) return res.status(400).json({ error: 'tournament_id is required' });

        const { data: rawTournament, error: tourErr } = await supabaseAdmin
          .schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (tourErr) return res.status(500).json({ error: tourErr.message });
        if (!rawTournament) return res.status(404).json({ error: 'Tournament not found' });
        const tournament = await promoteIfDeadlinePassed(supabaseAdmin, 'darts', rawTournament);

        const { data: players } = await supabaseAdmin.schema('darts').from('players').select('*').eq('tournament_id', tournament_id);
        const { data: matches } = await supabaseAdmin.schema('darts').from('matches').select('*').eq('tournament_id', tournament_id).order('round').order('match_number');

        const { data: entry } = await supabaseAdmin
          .schema('darts').from('tournament_entries').select('*').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
        let myPredictions = [];
        let myGroupMatchPredictions = [];
        let groupMatches = [];
        if (tournament.bracket_type === 'grand_slam') {
          const { data: gms } = await supabaseAdmin.schema('darts').from('group_matches').select('*').eq('tournament_id', tournament_id).order('group_letter').order('match_no');
          groupMatches = gms || [];
        }
        if (entry) {
          const { data: preds } = await supabaseAdmin.schema('darts').from('predictions').select('*').eq('entry_id', entry.id);
          myPredictions = preds || [];
          if (tournament.bracket_type === 'grand_slam') {
            const { data: gpreds } = await supabaseAdmin.schema('darts').from('group_match_predictions').select('*').eq('entry_id', entry.id);
            myGroupMatchPredictions = gpreds || [];
          }
        }

        // Same draw_finalized signal as the public endpoints, computed
        // here from the players list already being fetched above - this
        // is the response renderBracket() on the frontend actually uses
        // once someone is entered, so it needs the field here too. It
        // was missing from this specific action, which is why the picks
        // screen kept showing even after the field was added elsewhere.
        const drawFinalized = (players || []).every(p => !p.is_placeholder);

        return res.status(200).json({ tournament: { ...tournament, draw_finalized: drawFinalized }, players, matches, my_entry: entry || null, my_predictions: myPredictions, group_matches: groupMatches, my_group_match_predictions: myGroupMatchPredictions });
      }

      if (action === 'darts_submit_round_picks') {
        const { tournament_id, round, predictions: submittedPredictions } = req.body;
        if (!tournament_id || !round || !Array.isArray(submittedPredictions) || submittedPredictions.length === 0) {
          return res.status(400).json({ error: 'tournament_id, round, and at least one prediction are required' });
        }

        const { data: tournament, error: tourErr } = await supabaseAdmin
          .schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (tourErr) return res.status(500).json({ error: tourErr.message });
        if (!tournament) return res.status(404).json({ error: 'Tournament not found' });

        // Grand Slam knockout picks are a whole bracket, saved by
        // darts_submit_knockout_picks instead.
        if (tournament.bracket_type === 'grand_slam') {
          return res.status(400).json({ error: 'Grand Slam knockout picks are made as one full bracket — refresh the page.' });
        }
        if (tournament.bracket_type === 'world_champs') {
          return res.status(400).json({ error: 'Refresh the page to make your World Championship picks.' });
        }

        // Quarter-Finals, Semi-Finals and the Final each require a genuine
        // score guess alongside the winner pick (World Grand Prix sets, or
        // the tournament's own legs format - see dartsValidScores).
        const validScoresThisRound = dartsValidScores(tournament, round);
        const scoreRequiredThisRound = !!validScoresThisRound;

        // Real matches for this specific round, used to validate every
        // pick against who's actually playing — simpler than the old
        // whole-bracket cascading check, since a user can only ever be
        // shown matches where both real players are already confirmed.
        const { data: roundMatches, error: matchErr } = await supabaseAdmin
          .schema('darts').from('matches').select('*').eq('tournament_id', tournament_id).eq('round', round);
        if (matchErr) return res.status(500).json({ error: matchErr.message });
        const matchByNumber = {};
        roundMatches.forEach(m => { matchByNumber[m.match_number] = m; });

        for (const p of submittedPredictions) {
          const match = matchByNumber[p.match_number];
          if (!match) return res.status(400).json({ error: `Round ${round} match ${p.match_number} doesn't exist.` });
          if (!match.player1_id || !match.player2_id) {
            return res.status(400).json({ error: `Round ${round} match ${p.match_number} isn't confirmed yet — waiting on the previous round.` });
          }
          if (match.status === 'finished') {
            return res.status(403).json({ error: `Round ${round} match ${p.match_number} has already been played — predictions for it are locked.` });
          }
          if (p.predicted_winner_id !== match.player1_id && p.predicted_winner_id !== match.player2_id) {
            return res.status(400).json({ error: `Round ${round} match ${p.match_number}: pick must be one of the two real players in that match.` });
          }
          if (scoreRequiredThisRound && !validScoresThisRound.includes(p.predicted_score)) {
            return res.status(400).json({ error: `Round ${round} match ${p.match_number}: a score prediction is required too — must be one of: ${validScoresThisRound.join(', ')}.` });
          }
        }

        // Real bug fixed here: a partial submission (e.g. 15 of 16
        // matches picked) used to be accepted as if it were complete,
        // and the one-time lock below then permanently blocked ever
        // adding the missing pick - confirmed as a real, live case.
        // Every real match with both players confirmed and not yet
        // finished must now be included, or the whole submission is
        // rejected up front (nothing saved) with a message naming
        // exactly which match numbers are still missing.
        const pickableMatchNumbers = roundMatches
          .filter(m => m.player1_id && m.player2_id && m.status !== 'finished')
          .map(m => m.match_number);
        const submittedMatchNumbers = new Set(submittedPredictions.map(p => p.match_number));
        const missingMatchNumbers = pickableMatchNumbers.filter(n => !submittedMatchNumbers.has(n));
        if (missingMatchNumbers.length > 0) {
          return res.status(400).json({
            error: `You still need to pick a winner for match${missingMatchNumbers.length > 1 ? 'es' : ''} ${missingMatchNumbers.join(', ')} before you can submit this round — nothing has been saved yet.`,
            missing_match_numbers: missingMatchNumbers
          });
        }

        try {
          let { data: entry } = await supabaseAdmin
            .schema('darts').from('tournament_entries').select('*').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();

          if (!entry) {
            const { data: newEntry, error: entryErr } = await supabaseAdmin
              .schema('darts').from('tournament_entries')
              .insert({ tournament_id, user_id: user.id })
              .select().single();
            if (entryErr) return res.status(500).json({ error: entryErr.message });
            entry = newEntry;

            if (tournament.entry_fee > 0) {
              await supabaseAdmin.from('wallet_transactions').insert({
                user_id: user.id, type: 'entry_fee', amount: tournament.entry_fee,
                tournament_type: 'darts', tournament_id,
                description: `Entry fee — ${tournament.name}`
              });
            }
            await supabaseAdmin.schema('darts').from('tournaments')
              .update({ current_entries: (tournament.current_entries || 0) + 1, prize_pool: (tournament.prize_pool || 0) + tournament.entry_fee })
              .eq('id', tournament_id);
          }

          // Genuine one-time lock — once this round has already been
          // submitted for this entry, reject entirely rather than
          // silently replace. Submitting is a final action, not a
          // save-and-edit-anytime draft.
          const { data: existingForRound } = await supabaseAdmin
            .schema('darts').from('predictions').select('id').eq('entry_id', entry.id).eq('round', round).limit(1);
          if (existingForRound && existingForRound.length > 0) {
            return res.status(403).json({ error: `You've already submitted your picks for this round — they're locked in.` });
          }

          const rows = submittedPredictions.map(p => ({
            entry_id: entry.id, round, match_number: p.match_number, predicted_winner_id: p.predicted_winner_id,
            predicted_score: scoreRequiredThisRound ? p.predicted_score : null
          }));
          const { error: predErr } = await supabaseAdmin.schema('darts').from('predictions').insert(rows);
          if (predErr) return res.status(500).json({ error: predErr.message });

          return res.status(200).json({ success: true });
        } catch (err) {
          console.error('darts_submit_round_picks error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Real gap closed here: a fresh tournament auto-generates 32
      // placeholder players ("Seed 1", "Qualifier 1", etc.) with a fully
      // structured bracket, but until now there was no action to ever
      // replace those placeholder names with the real draw once it's
      // announced - admins had no way to do this at all. Renaming is all
      // this does; it deliberately doesn't touch the bracket pairings
      // (player1_id/player2_id on matches) since those are already set
      // correctly at creation time and a name-only edit shouldn't risk
      // disturbing them.
      if (action === 'darts_admin_set_players') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id, players } = req.body;
        if (!tournament_id || !Array.isArray(players) || players.length === 0) {
          return res.status(400).json({ error: 'tournament_id and a non-empty players array are required' });
        }
        for (const p of players) {
          if (!p.id || typeof p.name !== 'string') {
            return res.status(400).json({ error: 'Each player needs an id and a name' });
          }
        }

        try {
          const { data: existing, error: existingErr } = await supabaseAdmin
            .schema('darts').from('players').select('id').eq('tournament_id', tournament_id);
          if (existingErr) return res.status(500).json({ error: existingErr.message });
          const validIds = new Set((existing || []).map(p => p.id));
          const unknownIds = players.filter(p => !validIds.has(p.id));
          if (unknownIds.length > 0) {
            return res.status(400).json({ error: `${unknownIds.length} player id(s) don't belong to this tournament` });
          }

          for (const p of players) {
            const trimmed = p.name.trim();
            if (!trimmed) continue; // blank name = leave this slot as-is rather than blank it out
            const { error: updErr } = await supabaseAdmin
              .schema('darts').from('players')
              .update({ name: trimmed, is_placeholder: false })
              .eq('id', p.id).eq('tournament_id', tournament_id);
            if (updErr) return res.status(500).json({ error: updErr.message });
          }

          return res.status(200).json({ success: true, updated: players.length });
        } catch (err) {
          console.error('darts_admin_set_players error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'darts_admin_set_result') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id, round, match_number, winner_id, winning_score } = req.body;
        if (!tournament_id || !round || !match_number || !winner_id) {
          return res.status(400).json({ error: 'tournament_id, round, match_number, and winner_id are all required' });
        }

        // The only valid winning scores a real result can have this round
        // (World Grand Prix sets, or the tournament's own legs format).
        const { data: resultTournament } = await supabaseAdmin
          .schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (!resultTournament) return res.status(404).json({ error: 'Tournament not found' });
        const validScoresThisRound = dartsValidScores(resultTournament, round);
        const scoreRequiredThisRound = !!validScoresThisRound;
        if (scoreRequiredThisRound) {
          if (!winning_score || !validScoresThisRound.includes(winning_score)) {
            return res.status(400).json({ error: `A real winning score is required for this round — must be one of: ${validScoresThisRound.join(', ')}.` });
          }
        }

        // World Championship: one database function scores the match,
        // recalculates totals, fills the next round and settles the Final.
        if (resultTournament.bracket_type === 'world_champs') {
          const { data: wcRes, error: wcErr } = await supabaseAdmin.schema('darts').rpc('wc_set_result', {
            p_tournament: tournament_id, p_round: Number(round), p_match: Number(match_number), p_winner: winner_id, p_score: winning_score });
          if (wcErr) return res.status(400).json({ error: wcErr.message });
          return res.status(200).json({ success: true, ...(wcRes || {}) });
        }

        try {
          // Points double each round — later rounds are genuinely harder
          // to call correctly since they depend on multiple earlier
          // results going the way the user predicted too.
          const isGs = resultTournament.bracket_type === 'grand_slam';
          const POINTS_BY_ROUND = isGs ? DARTS_GS_KO_PTS : { 1: 1, 2: 2, 3: 4, 4: 8, 5: 16 };
          // Bonus for correctly guessing the exact winning score too. World
          // Grand Prix: a flat 2 (QF, SF, Final). Grand Slam: the same again
          // as the round's winner points (3 / 5 / 8 / 13).
          const SCORE_BONUS = isGs ? POINTS_BY_ROUND[round] : 2;

          const { error: matchErr } = await supabaseAdmin
            .schema('darts').from('matches')
            .update({ winner_id, status: 'finished', winning_score: scoreRequiredThisRound ? winning_score : null })
            .eq('tournament_id', tournament_id).eq('round', round).eq('match_number', match_number);
          if (matchErr) return res.status(500).json({ error: matchErr.message });

          // Score every prediction made for this exact match, scoped to
          // entries in this specific tournament (predictions themselves
          // have no tournament_id directly, only entry_id, which does).
          const { data: tournamentEntries } = await supabaseAdmin
            .schema('darts').from('tournament_entries').select('id').eq('tournament_id', tournament_id);
          const entryIds = (tournamentEntries || []).map(e => e.id);

          const { data: predsForMatch } = entryIds.length > 0
            ? await supabaseAdmin.schema('darts').from('predictions').select('id, entry_id, predicted_winner_id, predicted_score')
                .eq('round', round).eq('match_number', match_number).in('entry_id', entryIds)
            : { data: [] };

          for (const pred of (predsForMatch || [])) {
            const correctWinner = pred.predicted_winner_id === winner_id;
            let points = correctWinner ? POINTS_BY_ROUND[round] : 0;
            // Bonus only ever applies on top of a correct winner pick -
            // guessing the right score for the player who actually lost
            // makes no sense to reward.
            if (correctWinner && scoreRequiredThisRound && pred.predicted_score === winning_score) {
              points += SCORE_BONUS;
            }
            await supabaseAdmin.schema('darts').from('predictions').update({ points_earned: points }).eq('id', pred.id);
            if (points > 0) {
              const { data: entryRow } = await supabaseAdmin.schema('darts').from('tournament_entries').select('entry_points').eq('id', pred.entry_id).maybeSingle();
              await supabaseAdmin.schema('darts').from('tournament_entries')
                .update({ entry_points: (entryRow?.entry_points || 0) + points }).eq('id', pred.entry_id);
            }
          }

          // Advance the winner into the next round's match, if there is one
          if (round < 5) {
            const nextRound = round + 1;
            const nextMatchNumber = Math.ceil(match_number / 2);
            const isFirstFeeder = match_number % 2 === 1;
            const { data: nextMatch } = await supabaseAdmin
              .schema('darts').from('matches').select('*')
              .eq('tournament_id', tournament_id).eq('round', nextRound).eq('match_number', nextMatchNumber).maybeSingle();
            if (nextMatch) {
              const updateField = isFirstFeeder ? { player1_id: winner_id } : { player2_id: winner_id };
              await supabaseAdmin.schema('darts').from('matches').update(updateField)
                .eq('tournament_id', tournament_id).eq('round', nextRound).eq('match_number', nextMatchNumber);
            }
          } else {
            await supabaseAdmin.schema('darts').from('tournaments').update({ status: 'finished' }).eq('id', tournament_id);

            // Real gap closed here: the tournament was already correctly
            // marked finished the moment the Final's result went in, but
            // nothing ever actually paid anyone - this is a prediction
            // pool (entrants pick winners round by round, they don't
            // play the actual darts themselves), so the real winner is
            // whoever earned the most points overall across every round,
            // same winner-takes-all/tied-split convention already used
            // for Predictions and Fantasy - not specifically whoever
            // picked the real Final's winner correctly.
            const { data: allEntries } = await supabaseAdmin
              .schema('darts').from('tournament_entries')
              .select('id, entry_points').eq('tournament_id', tournament_id)
              .order('entry_points', { ascending: false })
              .order('id', { ascending: true });

            if (allEntries && allEntries.length > 0) {
              const { data: tForPrize } = await supabaseAdmin
                .schema('darts').from('tournaments').select('entry_fee').eq('id', tournament_id).maybeSingle();
              const topScore = allEntries[0].entry_points || 0;
              const winners = allEntries.filter(e => (e.entry_points || 0) === topScore);
              const prizePool = (tForPrize?.entry_fee || 0) * allEntries.length;
              const share = Math.floor(prizePool / winners.length);
              for (const w of winners) {
                await supabaseAdmin.schema('darts').from('tournament_entries')
                  .update({ prize_awarded: share }).eq('id', w.id);
              }
            }
          }

          return res.status(200).json({ success: true });
        } catch (err) {
          console.error('darts_admin_set_result error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // ---- Grand Slam of Darts (2026 format) ----
      // Window 1 (until closes_at): one match from each group - who wins
      // and the exact score. Picks can be changed until the deadline.
      if (action === 'darts_submit_group_match_picks') {
        const { tournament_id, picks } = req.body;
        if (!tournament_id || !Array.isArray(picks)) return res.status(400).json({ error: 'tournament_id and your group picks are required' });
        const { data: tournament } = await supabaseAdmin.schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (!tournament) return res.status(404).json({ error: 'Tournament not found' });
        if (tournament.bracket_type !== 'grand_slam') return res.status(400).json({ error: 'This tournament has no group stage.' });
        if (tournament.status === 'finished' || (tournament.closes_at && Date.now() >= new Date(tournament.closes_at).getTime())) {
          return res.status(403).json({ error: 'Group picks are closed — the group stage has started.' });
        }
        const { data: entry } = await supabaseAdmin.schema('darts').from('tournament_entries').select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
        if (!entry) return res.status(400).json({ error: 'Enter the tournament first, then make your group picks.' });
        const { data: gms } = await supabaseAdmin.schema('darts').from('group_matches').select('*').eq('tournament_id', tournament_id);
        if (!gms || !gms.length) return res.status(400).json({ error: "The group fixtures aren't set yet — come back once the draw is made." });
        const gmById = {};
        gms.forEach(m => { gmById[m.id] = m; });
        const scores = dartsGsGroupScores(tournament);
        const rows = [];
        const seen = new Set();
        const nowIso = new Date().toISOString();
        for (const pk of picks) {
          const gm = pk && gmById[pk.group_match_id];
          if (!gm) return res.status(400).json({ error: 'One of your picks is for a match that isn\'t in this tournament.' });
          if (seen.has(gm.group_letter)) return res.status(400).json({ error: `Group ${gm.group_letter}: pick just one match.` });
          seen.add(gm.group_letter);
          if (pk.predicted_winner_id !== gm.player1_id && pk.predicted_winner_id !== gm.player2_id) {
            return res.status(400).json({ error: `Group ${gm.group_letter}: the winner must be one of the two players in that match.` });
          }
          if (!scores.includes(pk.predicted_score)) {
            return res.status(400).json({ error: `Group ${gm.group_letter}: pick the winning score (${scores.join(', ')}).` });
          }
          rows.push({ entry_id: entry.id, group_match_id: gm.id, group_letter: gm.group_letter, predicted_winner_id: pk.predicted_winner_id, predicted_score: pk.predicted_score, points_earned: null, updated_at: nowIso });
        }
        // Groups left out of this save are cleared, so un-picking a group works.
        const { data: existing } = await supabaseAdmin.schema('darts').from('group_match_predictions').select('id, group_letter').eq('entry_id', entry.id);
        const dropIds = (existing || []).filter(x => !seen.has(x.group_letter)).map(x => x.id);
        if (dropIds.length) {
          const { error: delErr } = await supabaseAdmin.schema('darts').from('group_match_predictions').delete().in('id', dropIds);
          if (delErr) return res.status(500).json({ error: delErr.message });
        }
        if (rows.length) {
          const { error: upErr } = await supabaseAdmin.schema('darts').from('group_match_predictions').upsert(rows, { onConflict: 'entry_id,group_letter' });
          if (upErr) return res.status(500).json({ error: upErr.message });
        }
        return res.status(200).json({ success: true, saved: rows.length });
      }

      // Knockout picks, round by round. A round opens once all its real
      // pairings are known (Round Two = the group winners, later rounds =
      // the real winners of the round before) and closes at that round's
      // deadline in tournaments.round_closes_at (or as soon as one of its
      // matches has a result). Pick every match in the round - winner and
      // exact score; picks can be changed until the deadline.
      if (action === 'darts_submit_knockout_picks') {
        const { tournament_id, picks } = req.body;
        const round = Number(req.body.round);
        if (!tournament_id || !Array.isArray(picks) || !DARTS_GS_KO_ROUNDS.includes(round)) return res.status(400).json({ error: 'tournament_id, round and your picks are required' });
        const { data: tournament } = await supabaseAdmin.schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (!tournament) return res.status(404).json({ error: 'Tournament not found' });
        if (tournament.bracket_type !== 'grand_slam') return res.status(400).json({ error: 'This tournament has no knockout picks.' });
        const { data: entry } = await supabaseAdmin.schema('darts').from('tournament_entries').select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
        if (!entry) return res.status(400).json({ error: "You're not entered in this tournament." });
        const name = DARTS_GS_KO_NAMES[round];
        const { data: roundMatches } = await supabaseAdmin.schema('darts').from('matches').select('*').eq('tournament_id', tournament_id).eq('round', round);
        if ((roundMatches || []).length !== DARTS_GS_KO_MATCHES[round] || roundMatches.some(m => !m.player1_id || !m.player2_id)) {
          return res.status(400).json({ error: `${name} picks aren't open yet — they open once all the ${name} matches are known.` });
        }
        const closesAt = dartsGsRoundClosesAt(tournament, round);
        if (tournament.status === 'finished' || (closesAt && Date.now() >= closesAt.getTime()) || roundMatches.some(m => m.status === 'finished')) {
          return res.status(403).json({ error: `${name} picks are closed.` });
        }
        const scores = dartsValidScores(tournament, round) || [];
        const byNo = {};
        for (const p of picks) {
          const mn = Number(p && p.match_number);
          const m = roundMatches.find(x => x.match_number === mn);
          if (!m) return res.status(400).json({ error: `One of your picks is for a match that isn't in the ${name}.` });
          if (byNo[mn]) return res.status(400).json({ error: 'You picked the same match twice.' });
          const label = round === 5 ? 'the Final' : `${name} match ${mn}`;
          if (p.predicted_winner_id !== m.player1_id && p.predicted_winner_id !== m.player2_id) return res.status(400).json({ error: `${label}: your winner has to be one of the two players in that match.` });
          if (!scores.includes(p.predicted_score)) return res.status(400).json({ error: `${label}: pick the winning score too.` });
          byNo[mn] = { entry_id: entry.id, round, match_number: mn, predicted_winner_id: p.predicted_winner_id, predicted_score: p.predicted_score, points_earned: null };
        }
        const missing = roundMatches.filter(m => !byNo[m.match_number]).map(m => m.match_number);
        if (missing.length) return res.status(400).json({ error: `Pick every ${name} match — still to pick: match ${missing.join(', ')}. Nothing has been saved yet.` });
        const { error: upErr } = await supabaseAdmin.schema('darts').from('predictions').upsert(Object.values(byNo), { onConflict: 'entry_id,round,match_number' });
        if (upErr) return res.status(500).json({ error: upErr.message });
        return res.status(200).json({ success: true, saved: Object.keys(byNo).length });
      }

      // World Championship quarter-final / semi-final / Final picks for one
      // round. A round opens once every one of its players is known and locks
      // at its deadline. The picks sent are the player's full set for that
      // round: open picks not sent are removed; locked picks are never touched.
      if (action === 'darts_wc_submit_picks') {
        const { tournament_id, picks } = req.body;
        const round = Number(req.body.round);
        if (!tournament_id || !Array.isArray(picks) || !DARTS_WC_PICK_ROUNDS.includes(round)) return res.status(400).json({ error: 'Picks are for the quarter-finals, semi-finals and Final.' });
        const { data: tournament } = await supabaseAdmin.schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (!tournament || tournament.bracket_type !== 'world_champs') return res.status(400).json({ error: 'Tournament not found' });
        const { data: entry } = await supabaseAdmin.schema('darts').from('tournament_entries').select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
        if (!entry) return res.status(400).json({ error: "Enter the tournament first, then make your picks." });
        const name = DARTS_WC_NAMES[round];
        const now = Date.now();
        const { data: roundMatches } = await supabaseAdmin.schema('darts').from('matches').select('*').eq('tournament_id', tournament_id).eq('round', round);
        const byNo = {};
        (roundMatches || []).forEach(m => { byNo[m.match_number] = m; });
        const { data: existing } = await supabaseAdmin.schema('darts').from('predictions').select('*').eq('entry_id', entry.id).eq('round', round);
        const lockedPicks = (existing || []).filter(p => dartsWcLocked(tournament, byNo[p.match_number], now));
        if ((roundMatches || []).some(m => !m.player1_id || !m.player2_id)) return res.status(400).json({ error: `${name} picks open once all the players are known.` });
        const scores = dartsValidScores(tournament, round) || [];
        const rows = {};
        for (const p of picks) {
          const mn = Number(p && p.match_number);
          const m = byNo[mn];
          if (!m) return res.status(400).json({ error: `One of your picks is for a match that isn't in ${name}.` });
          const label = round === 7 ? 'The Final' : `${name} match ${mn}`;
          if (rows[mn]) return res.status(400).json({ error: `${label}: you picked the same match twice.` });
          if (!m.player1_id || !m.player2_id) return res.status(400).json({ error: `${label}: that match isn't known yet.` });
          if (dartsWcLocked(tournament, m, now)) {
            const same = lockedPicks.find(x => x.match_number === mn && x.predicted_winner_id === p.predicted_winner_id && x.predicted_score === p.predicted_score);
            if (same) continue;   // unchanged locked pick sent back - fine
            return res.status(403).json({ error: `${label}: picks for that match are closed. Nothing was saved.` });
          }
          if (p.predicted_winner_id !== m.player1_id && p.predicted_winner_id !== m.player2_id) return res.status(400).json({ error: `${label}: your winner has to be one of the two players in that match.` });
          if (!scores.includes(p.predicted_score)) return res.status(400).json({ error: `${label}: pick the winning score too (${scores.join(', ')}).` });
          rows[mn] = { entry_id: entry.id, round, match_number: mn, predicted_winner_id: p.predicted_winner_id, predicted_score: p.predicted_score, points_earned: null };
        }
        const dropIds = (existing || []).filter(x => !rows[x.match_number] && !lockedPicks.includes(x)).map(x => x.id);
        if (dropIds.length) {
          const { error: delErr } = await supabaseAdmin.schema('darts').from('predictions').delete().in('id', dropIds);
          if (delErr) return res.status(500).json({ error: delErr.message });
        }
        const list = Object.values(rows);
        if (list.length) {
          const { error: upErr } = await supabaseAdmin.schema('darts').from('predictions').upsert(list, { onConflict: 'entry_id,round,match_number' });
          if (upErr) return res.status(500).json({ error: upErr.message });
        }
        return res.status(200).json({ success: true, saved: list.length, removed: dropIds.length });
      }

      // World Championship team: 8 players, one from each group of 16 in the
      // draw: 2 gold (seeds 1-16), 2 silver (17-32), 4 bronze (unseeded), and
      // any one of them as captain. Can be changed until entries close.
      if (action === 'darts_wc_save_team') {
        const { tournament_id, captain_id } = req.body;
        const ids = Array.isArray(req.body.players) ? req.body.players.map(String) : [];
        if (!tournament_id) return res.status(400).json({ error: 'tournament_id is required' });
        const { data: tournament } = await supabaseAdmin.schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (!tournament || tournament.bracket_type !== 'world_champs') return res.status(400).json({ error: 'Tournament not found' });
        if (tournament.closes_at && Date.now() >= new Date(tournament.closes_at).getTime()) return res.status(403).json({ error: 'Teams are locked — the tournament has started.' });
        const { data: entry } = await supabaseAdmin.schema('darts').from('tournament_entries').select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
        if (!entry) return res.status(400).json({ error: 'Enter the tournament first, then pick your team.' });
        if (ids.length !== 8 || new Set(ids).size !== 8) return res.status(400).json({ error: 'Pick 8 different players.' });
        const { data: players } = await supabaseAdmin.schema('darts').from('players').select('id, name, seed').eq('tournament_id', tournament_id);
        const { data: r1 } = await supabaseAdmin.schema('darts').from('matches').select('match_number, player1_id, player2_id').eq('tournament_id', tournament_id).eq('round', 1);
        const sectionOf = {};
        (r1 || []).forEach(m => { sectionOf[m.player1_id] = sectionOf[m.player2_id] = dartsWcSectionOf(m.match_number); });
        const byId = {};
        (players || []).forEach(p => { byId[p.id] = p; });
        if (ids.some(id => !byId[id] || !sectionOf[id])) return res.status(400).json({ error: "One of those players isn't in this tournament." });
        const sections = new Set(ids.map(id => sectionOf[id]));
        if (sections.size !== 8) return res.status(400).json({ error: 'Pick one player from each of the 8 groups in the draw.' });
        for (const [tier, n] of Object.entries(DARTS_WC_TIER_COUNT)) {
          if (ids.filter(id => dartsWcTier(byId[id].seed) === tier).length !== n) return res.status(400).json({ error: 'Your team needs 2 gold, 2 silver and 4 bronze players.' });
        }
        if (!captain_id || !ids.includes(String(captain_id))) return res.status(400).json({ error: 'Pick one of your 8 players as captain.' });
        const team = { players: ids, captain: String(captain_id) };
        const { error: upErr } = await supabaseAdmin.schema('darts').from('tournament_entries').update({ fantasy_team: team }).eq('id', entry.id);
        if (upErr) return res.status(500).json({ error: upErr.message });
        return res.status(200).json({ success: true, team });
      }

      // Admin: record a group match (winner + score, e.g. 5-3) and score
      // everyone's picks for it. Safe to run again to correct a mistake -
      // points are recalculated, never doubled. When the group's third
      // match is in and the winner is clear (wins, then leg difference,
      // then legs won), the winner goes straight into their Round Two slot.
      if (action === 'darts_admin_set_group_match_result') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });
        const { tournament_id, group_match_id, winner_id, score } = req.body;
        if (!tournament_id || !group_match_id || !winner_id || !score) return res.status(400).json({ error: 'tournament_id, group_match_id, winner_id and score are required' });
        try {
          const { data: tournament } = await supabaseAdmin.schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
          if (!tournament || tournament.bracket_type !== 'grand_slam') return res.status(400).json({ error: 'Only Grand Slam tournaments have group matches.' });
          const { data: gm } = await supabaseAdmin.schema('darts').from('group_matches').select('*').eq('id', group_match_id).eq('tournament_id', tournament_id).maybeSingle();
          if (!gm) return res.status(404).json({ error: 'Group match not found' });
          if (winner_id !== gm.player1_id && winner_id !== gm.player2_id) return res.status(400).json({ error: 'The winner must be one of the two players in that match.' });
          if (!dartsGsGroupScores(tournament).includes(score)) return res.status(400).json({ error: `Score must be one of: ${dartsGsGroupScores(tournament).join(', ')}` });
          const [wLegs, lLegs] = score.split('-').map(Number);
          const updated = { ...gm, winner_id, status: 'finished',
            player1_legs: winner_id === gm.player1_id ? wLegs : lLegs, player2_legs: winner_id === gm.player2_id ? wLegs : lLegs };

          // Work out what the group would look like first, so a correction
          // can't quietly swap a Round Two player once the bracket is in play.
          const { data: groupRows } = await supabaseAdmin.schema('darts').from('group_matches').select('*').eq('tournament_id', tournament_id).eq('group_letter', gm.group_letter);
          const after = (groupRows || []).map(m => m.id === gm.id ? updated : m);
          const standing = dartsGsGroupStanding(after);
          const placed = await dartsGsGroupSlot(supabaseAdmin, tournament_id, gm.group_letter);
          const newWinner = standing && standing.decided ? standing.order[0] : null;
          if (placed.current && placed.current !== newWinner && (placed.finished || await dartsGsKoPicksExist(supabaseAdmin, tournament_id))) {
            return res.status(400).json({ error: `That would change who won Group ${gm.group_letter}, but knockout picks have already been made with them in Round Two. Nothing was saved.` });
          }

          const { error: upErr } = await supabaseAdmin.schema('darts').from('group_matches')
            .update({ winner_id, status: 'finished', player1_legs: updated.player1_legs, player2_legs: updated.player2_legs }).eq('id', gm.id);
          if (upErr) return res.status(500).json({ error: upErr.message });

          const { data: entries } = await supabaseAdmin.schema('darts').from('tournament_entries').select('id, entry_points').eq('tournament_id', tournament_id);
          const pointsByEntry = {};
          (entries || []).forEach(e => { pointsByEntry[e.id] = e.entry_points || 0; });
          const { data: preds } = await supabaseAdmin.schema('darts').from('group_match_predictions').select('*').eq('group_match_id', gm.id);
          let scored = 0;
          for (const pred of (preds || [])) {
            if (!(pred.entry_id in pointsByEntry)) continue;
            const pts = dartsGsGroupPickPoints(pred, updated);
            const delta = pts - (pred.points_earned || 0);
            await supabaseAdmin.schema('darts').from('group_match_predictions').update({ points_earned: pts }).eq('id', pred.id);
            if (delta !== 0) {
              pointsByEntry[pred.entry_id] += delta;
              await supabaseAdmin.schema('darts').from('tournament_entries').update({ entry_points: pointsByEntry[pred.entry_id] }).eq('id', pred.entry_id);
            }
            scored++;
          }

          // Saturday's result decides the other two days: the loser plays the
          // 2nd player on Sunday, the winner plays them on Monday (Groups
          // A-H) or Tuesday (I-P) at 19:00. A day already set by hand for
          // that same date (e.g. a Sunday session time) is kept.
          if (gm.match_no === 1) {
            const loser = winner_id === gm.player1_id ? gm.player2_id : gm.player1_id;
            const others = (groupRows || []).filter(m => m.match_no !== 1);
            const sunday = others.find(m => m.player1_id === loser || m.player2_id === loser);
            const later = others.find(m => m !== sunday);
            const days = dartsGsGroupDays(tournament, gm.group_letter);
            for (const [m, text] of [[sunday, days.sunday], [later, days.later]]) {
              if (!m || !text) continue;
              const dayPart = text.split(' ').slice(0, 3).join(' ');
              const cur = String(m.scheduled_day || '');
              if (cur.startsWith(dayPart) && !/set by Saturday/i.test(cur)) continue;
              await supabaseAdmin.schema('darts').from('group_matches').update({ scheduled_day: text }).eq('id', m.id);
            }
          }

          let groupNote = null;
          if (standing) {
            if (standing.decided) {
              await dartsGsPlaceGroupWinner(supabaseAdmin, tournament_id, gm.group_letter, standing.order);
              groupNote = 'winner';
            } else {
              await dartsGsPlaceGroupWinner(supabaseAdmin, tournament_id, gm.group_letter, null);
              groupNote = 'tie';
            }
          }
          return res.status(200).json({ success: true, scored, group: groupNote });
        } catch (err) {
          console.error('darts_admin_set_group_match_result error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Admin: choose a group winner by hand - for a tie that leg
      // difference and legs won can't split (the PDC then uses legs won
      // against throw, averages, or a nine-dart shoot-out).
      if (action === 'darts_admin_set_group_winner') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });
        const { tournament_id, group_letter, winner_id } = req.body;
        if (!tournament_id || !group_letter || !winner_id) return res.status(400).json({ error: 'tournament_id, group_letter and winner_id are required' });
        try {
          const { data: groupRows } = await supabaseAdmin.schema('darts').from('group_matches').select('*').eq('tournament_id', tournament_id).eq('group_letter', group_letter);
          if (!groupRows || groupRows.length !== 3 || groupRows.some(m => m.status !== 'finished')) return res.status(400).json({ error: `Enter all three Group ${group_letter} results first.` });
          const standing = dartsGsGroupStanding(groupRows);
          if (!standing.order.includes(winner_id)) return res.status(400).json({ error: `That player isn't in Group ${group_letter}.` });
          const placed = await dartsGsGroupSlot(supabaseAdmin, tournament_id, group_letter);
          if (placed.current && placed.current !== winner_id && (placed.finished || await dartsGsKoPicksExist(supabaseAdmin, tournament_id))) {
            return res.status(400).json({ error: 'Knockout picks have already been made with the current group winner — it can\'t change now.' });
          }
          await dartsGsPlaceGroupWinner(supabaseAdmin, tournament_id, group_letter, [winner_id, ...standing.order.filter(id => id !== winner_id)]);
          return res.status(200).json({ success: true });
        } catch (err) {
          console.error('darts_admin_set_group_winner error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // A player's Grand Slam picks, opened from the leaderboard. Group
      // picks show once group picks have closed, and each knockout round's
      // picks once that round has closed - before that only the player sees
      // their own.
      if (action === 'darts_get_entry_picks') {
        const { tournament_id, entry_id } = req.body;
        if (!tournament_id || !entry_id) return res.status(400).json({ error: 'tournament_id and entry_id are required' });
        const { data: tournament } = await supabaseAdmin.schema('darts').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (!tournament) return res.status(404).json({ error: 'Tournament not found' });
        const { data: entry } = await supabaseAdmin.schema('darts').from('tournament_entries').select('*').eq('id', entry_id).eq('tournament_id', tournament_id).maybeSingle();
        if (!entry) return res.status(404).json({ error: 'Entry not found' });
        const isMine = entry.user_id === user.id;
        const now = Date.now();
        const { data: players } = await supabaseAdmin.schema('darts').from('players').select('id, name, country, group_letter, group_position').eq('tournament_id', tournament_id);
        const pl = {};
        (players || []).forEach(p => { pl[p.id] = { name: p.name, country: p.country }; });
        const { data: koMatches } = await supabaseAdmin.schema('darts').from('matches').select('*').eq('tournament_id', tournament_id).gte('round', 2);
        const groupOpen = tournament.status !== 'finished' && tournament.closes_at && now < new Date(tournament.closes_at).getTime();
        const roundClosed = r => {
          const at = dartsGsRoundClosesAt(tournament, r);
          return tournament.status === 'finished' || (at && now >= at.getTime()) || (koMatches || []).some(m => m.round === r && m.status === 'finished');
        };

        // World Championship: every pick in one list, each one shown to
        // other players once that match's picks have locked.
        if (tournament.bracket_type === 'world_champs') {
          const { data: allMatches } = await supabaseAdmin.schema('darts').from('matches').select('*').eq('tournament_id', tournament_id);
          const mOf = (r, n) => (allMatches || []).find(k => k.round === r && k.match_number === n) || {};
          const { data: wp } = await supabaseAdmin.schema('darts').from('predictions').select('*').eq('entry_id', entry.id);
          const hiddenByRound = {};
          const knockout = [];
          (wp || []).forEach(x => {
            const m = mOf(x.round, x.match_number);
            if (!isMine && !dartsWcLocked(tournament, m, now)) {
              const at = dartsWcLockAt(tournament, m);
              const h = hiddenByRound[x.round] = hiddenByRound[x.round] || { round: x.round, name: DARTS_WC_NAMES[x.round], closes_at: null };
              if (at && (!h.closes_at || at.toISOString() < h.closes_at)) h.closes_at = at.toISOString();
              return;
            }
            const done = m.status === 'finished';
            knockout.push({ round: x.round, match_number: x.match_number,
              pick: pl[x.predicted_winner_id] || null, predicted_score: x.predicted_score,
              player1: pl[m.player1_id] || null, player2: pl[m.player2_id] || null, status: done ? 'finished' : 'upcoming',
              winner: done ? (pl[m.winner_id] || null) : null, score: done ? m.winning_score : null, points_earned: x.points_earned });
          });
          knockout.sort((a, b) => a.round - b.round || a.match_number - b.match_number);
          // The team: shown to others once entries have closed.
          const teamLocked = tournament.closes_at && now >= new Date(tournament.closes_at).getTime();
          const ft = entry.fantasy_team || null;
          let team = null;
          if (ft && Array.isArray(ft.players) && (isMine || teamLocked)) {
            team = ft.players.map(pid => {
              const wins = (allMatches || []).filter(k => k.round <= 4 && k.status === 'finished' && k.winner_id === pid);
              const lost = (allMatches || []).find(k => k.round <= 4 && k.status === 'finished' && (k.player1_id === pid || k.player2_id === pid) && k.winner_id !== pid);
              const cap = ft.captain === pid;
              const pp = (players || []).find(k => k.id === pid);
              const pts = wins.reduce((s, k) => s + (cap ? dartsWcCaptainPts(pp && pp.seed, DARTS_WC_TEAM_PTS[k.round]) : DARTS_WC_TEAM_PTS[k.round]), 0);
              return { player: pp ? { name: pp.name, country: pp.country, seed: pp.seed || null } : null, tier: dartsWcTier(pp && pp.seed), captain: cap, wins: wins.length, out_in: lost ? DARTS_WC_NAMES[lost.round] : null, points: pts };
            });
          }
          const { data: wu } = await supabaseAdmin.from('users').select('display_name, username').eq('id', entry.user_id).maybeSingle();
          return res.status(200).json({
            player: { name: (wu && (wu.display_name || wu.username)) || 'Unknown', entry_points: entry.entry_points || 0, is_me: isMine },
            format: 'world_champs', round_names: DARTS_WC_NAMES,
            team, team_hidden: !team && !!ft, team_locks_at: tournament.closes_at,
            group: [], group_hidden: false, knockout,
            knockout_hidden_rounds: Object.values(hiddenByRound).sort((a, b) => a.round - b.round)
          });
        }

        let group = [];
        let groupHidden = false;
        if (tournament.bracket_type === 'grand_slam') {
          if (groupOpen && !isMine) groupHidden = true;
          else {
            const { data: gp } = await supabaseAdmin.schema('darts').from('group_match_predictions').select('*').eq('entry_id', entry.id);
            const gmIds = (gp || []).map(x => x.group_match_id);
            const { data: gms } = gmIds.length ? await supabaseAdmin.schema('darts').from('group_matches').select('*').in('id', gmIds) : { data: [] };
            const gmById = {};
            (gms || []).forEach(m => { gmById[m.id] = m; });
            group = (gp || []).map(x => {
              const m = gmById[x.group_match_id] || {};
              const done = m.status === 'finished' && m.winner_id;
              const score = done ? (m.winner_id === m.player1_id ? `${m.player1_legs}-${m.player2_legs}` : `${m.player2_legs}-${m.player1_legs}`) : null;
              const opp = x.predicted_winner_id === m.player1_id ? m.player2_id : m.player1_id;
              return { group_letter: x.group_letter, match_no: m.match_no, scheduled_day: m.scheduled_day,
                pick: pl[x.predicted_winner_id] || null, predicted_score: x.predicted_score, opponent: pl[opp] || null,
                status: done ? 'finished' : 'upcoming', winner: done ? (pl[m.winner_id] || null) : null, score, points_earned: x.points_earned };
            }).sort((a, b) => a.group_letter.localeCompare(b.group_letter));
          }
        }

        // Rounds whose picks are still secret from other players.
        const hiddenRounds = isMine ? [] : DARTS_GS_KO_ROUNDS.filter(r => !roundClosed(r)
          && (koMatches || []).filter(m => m.round === r).every(m => m.player1_id && m.player2_id));
        const { data: kp } = await supabaseAdmin.schema('darts').from('predictions').select('*').eq('entry_id', entry.id).gte('round', 2);
        const knockout = (kp || []).filter(x => isMine || roundClosed(x.round)).map(x => {
          const m = (koMatches || []).find(k => k.round === x.round && k.match_number === x.match_number) || {};
          return { round: x.round, match_number: x.match_number, pick: pl[x.predicted_winner_id] || null, predicted_score: x.predicted_score,
            player1: pl[m.player1_id] || null, player2: pl[m.player2_id] || null, status: m.status === 'finished' ? 'finished' : 'upcoming',
            winner: m.status === 'finished' ? (pl[m.winner_id] || null) : null, score: m.status === 'finished' ? m.winning_score : null, points_earned: x.points_earned };
        }).sort((a, b) => a.round - b.round || a.match_number - b.match_number);

        const { data: u } = await supabaseAdmin.from('users').select('display_name, username').eq('id', entry.user_id).maybeSingle();
        return res.status(200).json({
          player: { name: (u && (u.display_name || u.username)) || 'Unknown', entry_points: entry.entry_points || 0, is_me: isMine },
          group, group_hidden: groupHidden, knockout,
          knockout_hidden_rounds: hiddenRounds.map(r => { const at = dartsGsRoundClosesAt(tournament, r); return { round: r, name: DARTS_GS_KO_NAMES[r], closes_at: at ? at.toISOString() : null }; }),
          group_closes_at: tournament.closes_at
        });
      }

      if (action === 'darts_get_leaderboard') {
        const { tournament_id } = req.body;
        if (!tournament_id) return res.status(400).json({ error: 'tournament_id is required' });

        const { data: entries, error: entriesErr } = await supabaseAdmin
          .schema('darts').from('tournament_entries').select('*').eq('tournament_id', tournament_id).order('entry_points', { ascending: false });
        if (entriesErr) return res.status(500).json({ error: entriesErr.message });

        const userIds = entries.map(e => e.user_id);
        const { data: users } = userIds.length > 0
          ? await usersByIds(supabaseAdmin, userIds, 'id, display_name, username, avatar_type, avatar_url')
          : { data: [] };
        const byId = {};
        const avatarById = {};
        (users || []).forEach(u => { byId[u.id] = u.display_name || u.username; avatarById[u.id] = pickAvatarUrl(u); });

        const { data: lbTournament } = await supabaseAdmin.schema('darts').from('tournaments').select('name, bracket_type').eq('id', tournament_id).maybeSingle();
        // Equal points share a rank (1, 2, 2, 4).
        let lastPts = null, lastRank = 0;
        return res.status(200).json({
          tournament_name: lbTournament ? lbTournament.name : null,
          bracket_type: lbTournament ? lbTournament.bracket_type : null,
          leaderboard: entries.map((e, i) => {
            const pts = e.entry_points || 0;
            if (pts !== lastPts) { lastRank = i + 1; lastPts = pts; }
            return { rank: lastRank, entry_id: e.id, user_id: e.user_id, display_name: byId[e.user_id] || 'Unknown', avatar_url: avatarById[e.user_id] || null, entry_points: e.entry_points, prize_awarded: e.prize_awarded || 0 };
          })
        });
      }

      // ---- Champions League: pick one team per matchday/round, never reuse a team ----
      if (action === 'cl_get_tournament') {
        const { tournament_id } = req.body;
        if (!tournament_id) return res.status(400).json({ error: 'tournament_id is required' });

        const { data: rawTournament, error: tourErr } = await supabaseAdmin
          .schema('champions_league').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (tourErr) return res.status(500).json({ error: tourErr.message });
        if (!rawTournament) return res.status(404).json({ error: 'Tournament not found' });
        const tournament = await promoteIfDeadlinePassed(supabaseAdmin, 'champions_league', rawTournament);

        const { data: allTeams } = await supabaseAdmin.schema('champions_league').from('teams').select('*').eq('tournament_id', tournament_id);
        const { data: matches } = await supabaseAdmin.schema('champions_league').from('matches').select('*').eq('tournament_id', tournament_id);
        // Only offer teams that are actually in this tournament's fixtures.
        // Confirmed live (Oct 2026): spare copies of teams, and clubs not in
        // this season's competition, sat in the teams table and showed in
        // the pick list - a pick on a spare copy was never scored. Before
        // any fixtures exist (pre-draw) the full list is returned as before.
        const teamsInFixtures = new Set();
        (matches || []).forEach(m => { teamsInFixtures.add(m.home_team_id); teamsInFixtures.add(m.away_team_id); });
        const teams = teamsInFixtures.size ? (allTeams || []).filter(t => teamsInFixtures.has(t.id)) : (allTeams || []);

        let myEntry = null, myPicks = [];
        if (user) {
          const { data: entry } = await supabaseAdmin
            .schema('champions_league').from('tournament_entries').select('*').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
          myEntry = entry || null;
          if (myEntry) {
            const { data: picks } = await supabaseAdmin.schema('champions_league').from('picks').select('*').eq('entry_id', myEntry.id);
            myPicks = picks || [];
          }
        }

        return res.status(200).json({ tournament, teams: teams || [], matches: matches || [], my_entry: myEntry, my_picks: myPicks });
      }

      if (action === 'cl_submit_pick') {
        const { tournament_id, matchday, round, team_id, predicted_home_score, predicted_away_score } = req.body;
        if (!tournament_id || !team_id || (!matchday && !round)) {
          return res.status(400).json({ error: 'tournament_id, team_id, and either matchday or round are required' });
        }

        const { data: tournament, error: tourErr } = await supabaseAdmin
          .schema('champions_league').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
        if (tourErr) return res.status(500).json({ error: tourErr.message });
        if (!tournament) return res.status(404).json({ error: 'Tournament not found' });

        // Real matches for this specific matchday/round - the pick must
        // be one of the two teams actually playing, and that match must
        // not have kicked off yet.
        let matchQuery = supabaseAdmin.schema('champions_league').from('matches').select('*').eq('tournament_id', tournament_id);
        matchQuery = matchday ? matchQuery.eq('matchday', matchday) : matchQuery.eq('round', round);
        const { data: roundMatches, error: matchErr } = await matchQuery;
        if (matchErr) return res.status(500).json({ error: matchErr.message });

        const match = (roundMatches || []).find(m => m.home_team_id === team_id || m.away_team_id === team_id);
        if (!match) return res.status(400).json({ error: 'That team is not playing in this matchday/round.' });

        // Real fix per explicit request: this used to only check the
        // specific team's own match kickoff, meaning someone could still
        // pick a team playing later in the same matchday even after
        // earlier games had already kicked off. Now locks everyone the
        // moment the very first game of the whole matchday/round starts,
        // matching LMS's rule exactly - regardless of which team they're
        // trying to pick.
        const anyRoundMatchStarted = (roundMatches || []).some(m => m.status === 'live' || m.status === 'finished');
        const earliestRoundKickoff = (roundMatches || []).reduce((min, m) => {
          if (!m.kickoff_time) return min;
          const t = new Date(m.kickoff_time).getTime();
          return (min === null || t < min) ? t : min;
        }, null);
        const roundDeadlinePassed = anyRoundMatchStarted || (earliestRoundKickoff !== null && Date.now() >= earliestRoundKickoff);
        if (roundDeadlinePassed) {
          return res.status(403).json({ error: 'The first game of this matchday has already kicked off — picks are locked.' });
        }

        // Knockout rounds beyond the last-16 require an exact score
        // prediction alongside the team pick, same as darts' bracket.
        const scoreRequiredRounds = ['qf', 'sf', 'final'];
        if (scoreRequiredRounds.includes(round)) {
          if (predicted_home_score === undefined || predicted_home_score === null || predicted_away_score === undefined || predicted_away_score === null) {
            return res.status(400).json({ error: 'A score prediction is required for this round.' });
          }
        }

        try {
          const { data: entry } = await supabaseAdmin
            .schema('champions_league').from('tournament_entries').select('*').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
          if (!entry) return res.status(403).json({ error: 'You need to enter this tournament before picking.' });

          // Core rule: a team, once picked by this entry ANYWHERE in the
          // tournament (any past matchday or round), can never be picked
          // again. Checked against every one of this entry's own prior
          // picks, not just the current matchday/round.
          const { data: allPicks } = await supabaseAdmin.schema('champions_league').from('picks').select('team_id').eq('entry_id', entry.id);
          // Compared by the real club (external_team_id), not just the row
          // id, so two copies of the same club can never both be picked.
          const pickedIds = (allPicks || []).map(p => p.team_id);
          const { data: clubRows } = await supabaseAdmin.schema('champions_league').from('teams')
            .select('id, external_team_id').in('id', [team_id, ...pickedIds]);
          const clubOf = {};
          (clubRows || []).forEach(t => { clubOf[t.id] = t.external_team_id || t.id; });
          const thisClub = clubOf[team_id] || team_id;
          if ((allPicks || []).some(p => p.team_id === team_id || (clubOf[p.team_id] || p.team_id) === thisClub)) {
            return res.status(403).json({ error: 'You have already used this team earlier in the tournament — each team can only be picked once.' });
          }

          // Real fix per explicit request: league phase matchdays now
          // allow up to 3 picks each, deliberately burning through more
          // of the 36-team pool faster - this is the actual, intended
          // jeopardy mechanic, not a bug. Knockout rounds (round-based,
          // not matchday-based) stay locked at exactly 1 pick each,
          // since the real competition itself only has 2 teams left by
          // the final - allowing more than 1 there would be mathematically
          // impossible at that stage.
          const picksAllowedForThisStage = matchday ? 3 : 1;
          let existingPicksQuery = supabaseAdmin.schema('champions_league').from('picks').select('id').eq('entry_id', entry.id);
          existingPicksQuery = matchday ? existingPicksQuery.eq('matchday', matchday) : existingPicksQuery.eq('round', round);
          const { data: existingPicksForStage } = await existingPicksQuery;
          if ((existingPicksForStage || []).length >= picksAllowedForThisStage) {
            return res.status(403).json({ error: matchday
              ? `You've already made all ${picksAllowedForThisStage} picks for this matchday — it's locked in.`
              : 'You have already picked for this round — it\'s locked in.' });
          }

          const { error: insertErr } = await supabaseAdmin.schema('champions_league').from('picks')
            .insert({
              entry_id: entry.id, matchday: matchday || null, round: round || null, team_id,
              predicted_home_score: predicted_home_score ?? null, predicted_away_score: predicted_away_score ?? null
            });
          if (insertErr) return res.status(500).json({ error: insertErr.message });

          return res.status(200).json({ success: true });
        } catch (err) {
          console.error('cl_submit_pick error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'cl_admin_set_result') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { match_id, home_score, away_score } = req.body;
        if (!match_id || home_score === undefined || away_score === undefined) {
          return res.status(400).json({ error: 'match_id, home_score, and away_score are required' });
        }

        try {
          const { data: match, error: matchErr } = await supabaseAdmin
            .schema('champions_league').from('matches').select('*').eq('id', match_id).maybeSingle();
          if (matchErr) return res.status(500).json({ error: matchErr.message });
          if (!match) return res.status(404).json({ error: 'Match not found' });

          const winnerTeamId = home_score > away_score ? match.home_team_id : away_score > home_score ? match.away_team_id : null;

          await supabaseAdmin.schema('champions_league').from('matches')
            .update({ status: 'finished', home_score, away_score, winner_team_id: winnerTeamId })
            .eq('id', match_id);

          // League phase matchdays escalate gently (3pts), knockout
          // rounds escalate more sharply as they get harder to call
          // correctly — same spirit as darts' round-doubling scheme.
          const POINTS_BY_STAGE = { matchday: 3, r16: 6, qf: 8, sf: 10, final: 15 };
          const stageKey = match.matchday ? 'matchday' : match.round;
          const winPoints = POINTS_BY_STAGE[stageKey] || 3;

          const matchFilter = match.matchday
            ? { matchday: match.matchday }
            : { round: match.round };

          const { data: allRelevantPicksRaw } = await supabaseAdmin
            .schema('champions_league').from('picks').select('*')
            .match(matchFilter)
            .in('team_id', [match.home_team_id, match.away_team_id]);
          const allRelevantPicks = allRelevantPicksRaw || [];

          for (const pick of allRelevantPicks) {
            const pickedWinner = pick.team_id === winnerTeamId;
            // Real bug fixed here: is_auto_pick was set on every
            // deadline-missed auto-assignment, but never actually checked
            // anywhere when awarding points - despite the whole point of
            // flagging them being that a missed pick should never score,
            // even if the random team happens to win. Confirmed by
            // searching the entire file: this flag was write-only.
            let points = (pickedWinner && !pick.is_auto_pick) ? winPoints : 0;
            // Score-round bonus: exact score prediction also correct
            if (pickedWinner && !pick.is_auto_pick && ['qf', 'sf', 'final'].includes(match.round)
                && pick.predicted_home_score === home_score && pick.predicted_away_score === away_score) {
              points += Math.round(winPoints / 2);
            }
            await supabaseAdmin.schema('champions_league').from('picks')
              .update({ result: pickedWinner ? 'win' : 'loss', points_earned: points })
              .eq('id', pick.id);

            if (points > 0) {
              const { data: entryRow } = await supabaseAdmin.schema('champions_league').from('tournament_entries').select('entry_points').eq('id', pick.entry_id).maybeSingle();
              await supabaseAdmin.schema('champions_league').from('tournament_entries')
                .update({ entry_points: (entryRow?.entry_points || 0) + points }).eq('id', pick.entry_id);
            }
          }

          // Real gap closed here: Champions League genuinely supports a
          // knockout phase in its own scoring table (r16/qf/sf/final),
          // but nothing ever finished the tournament or paid anyone once
          // it reached the end - the Final is the real end, same as
          // darts' Round 5, and the real winner is whoever earned the
          // most points overall (winner-takes-all/tied-split, same
          // convention as every other sport here).
          if (match.round === 'final') {
            await supabaseAdmin.schema('champions_league').from('tournaments').update({ status: 'finished' }).eq('id', match.tournament_id);

            const { data: allEntries } = await supabaseAdmin
              .schema('champions_league').from('tournament_entries')
              .select('id, entry_points').eq('tournament_id', match.tournament_id)
              .order('entry_points', { ascending: false })
              .order('id', { ascending: true });

            if (allEntries && allEntries.length > 0) {
              const { data: tForPrize } = await supabaseAdmin
                .schema('champions_league').from('tournaments').select('entry_fee').eq('id', match.tournament_id).maybeSingle();
              const topScore = allEntries[0].entry_points || 0;
              const winners = allEntries.filter(e => (e.entry_points || 0) === topScore);
              const prizePool = (tForPrize?.entry_fee || 0) * allEntries.length;
              const share = Math.floor(prizePool / winners.length);
              for (const w of winners) {
                await supabaseAdmin.schema('champions_league').from('tournament_entries')
                  .update({ prize_awarded: share }).eq('id', w.id);
              }
            }
          }

          return res.status(200).json({ success: true, scored_picks: allRelevantPicks.length });
        } catch (err) {
          console.error('cl_admin_set_result error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'cl_get_leaderboard') {
        const { tournament_id } = req.body;
        if (!tournament_id) return res.status(400).json({ error: 'tournament_id is required' });

        const { data: entries, error: entriesErr } = await supabaseAdmin
          .schema('champions_league').from('tournament_entries').select('*').eq('tournament_id', tournament_id).order('entry_points', { ascending: false });
        if (entriesErr) return res.status(500).json({ error: entriesErr.message });

        const userIds = entries.map(e => e.user_id);
        const { data: users } = userIds.length > 0
          ? await usersByIds(supabaseAdmin, userIds, 'id, display_name, username, avatar_type, avatar_url')
          : { data: [] };
        const byId = {};
        const avatarById = {};
        (users || []).forEach(u => { byId[u.id] = u.display_name || u.username; avatarById[u.id] = pickAvatarUrl(u); });

        return res.status(200).json({
          leaderboard: entries.map((e, i) => ({ rank: i + 1, entry_id: e.id, display_name: byId[e.user_id] || 'Unknown', avatar_url: avatarById[e.user_id] || null, entry_points: e.entry_points }))
        });
      }

      // One player's Champions League picks, for the leaderboard pop-up.
      // Read only. Another player's picks only show once that matchday/round
      // has locked (its first game has kicked off), so nobody can copy
      // upcoming picks; your own picks always show.
      if (action === 'cl_get_entry_picks') {
        const { tournament_id, entry_id } = req.body;
        if (!user) return res.status(401).json({ error: 'Please log in.' });
        if (!tournament_id || !entry_id) return res.status(400).json({ error: 'tournament_id and entry_id are required' });
        try {
          const { data: entry } = await supabaseAdmin.schema('champions_league').from('tournament_entries')
            .select('id, user_id, entry_points').eq('id', entry_id).eq('tournament_id', tournament_id).maybeSingle();
          if (!entry) return res.status(404).json({ error: 'Player not found' });
          const [{ data: allTeams }, { data: matches }, { data: picks }, { data: player }] = await Promise.all([
            supabaseAdmin.schema('champions_league').from('teams').select('id, name, short_name, crest_url, external_team_id').eq('tournament_id', tournament_id),
            supabaseAdmin.schema('champions_league').from('matches').select('*').eq('tournament_id', tournament_id),
            supabaseAdmin.schema('champions_league').from('picks').select('*').eq('entry_id', entry.id),
            supabaseAdmin.from('users').select('id, display_name, username, avatar_type, avatar_url').eq('id', entry.user_id).maybeSingle()
          ]);
          const stageOf = x => x.matchday ? 'md:' + x.matchday : 'r:' + x.round;
          const lockAt = {};
          (matches || []).forEach(m => {
            const k = stageOf(m);
            const t = (m.status === 'live' || m.status === 'finished') ? 0 : (m.kickoff_time ? new Date(m.kickoff_time).getTime() : null);
            if (t !== null && (lockAt[k] === undefined || t < lockAt[k])) lockAt[k] = t;
          });
          const isMe = entry.user_id === user.id, now = Date.now();
          const shown = (picks || []).filter(p => isMe || (lockAt[stageOf(p)] !== undefined && now >= lockAt[stageOf(p)]));
          const teamById = {};
          (allTeams || []).forEach(t => { teamById[t.id] = t; });
          const inFixtures = new Set();
          (matches || []).forEach(m => { inFixtures.add(m.home_team_id); inFixtures.add(m.away_team_id); });
          const teams = inFixtures.size ? (allTeams || []).filter(t => inFixtures.has(t.id)) : (allTeams || []);
          const out = shown.map(p => {
            const m = (matches || []).find(x => stageOf(x) === stageOf(p) && (x.home_team_id === p.team_id || x.away_team_id === p.team_id));
            const home = m ? m.home_team_id === p.team_id : null;
            const opp = m ? teamById[home ? m.away_team_id : m.home_team_id] : null;
            return {
              matchday: p.matchday, round: p.round, team_id: p.team_id,
              club: (teamById[p.team_id] && teamById[p.team_id].external_team_id) || p.team_id,
              opponent: opp ? opp.name : null, home,
              kickoff_time: m ? m.kickoff_time : null, status: m ? m.status : null,
              score: m && m.home_score != null && m.away_score != null ? (home ? m.home_score + '-' + m.away_score : m.away_score + '-' + m.home_score) : null,
              predicted_home_score: p.predicted_home_score, predicted_away_score: p.predicted_away_score,
              result: p.result, points_earned: p.points_earned, is_auto_pick: p.is_auto_pick
            };
          });
          return res.status(200).json({
            player: { name: (player && (player.display_name || player.username)) || 'Unknown', avatar_url: player ? pickAvatarUrl(player) : null, entry_points: entry.entry_points || 0, is_me: isMe },
            picks: out,
            hidden_count: (picks || []).length - shown.length,
            teams: teams.map(t => ({ id: t.id, name: t.name, short_name: t.short_name, crest_url: t.crest_url, club: t.external_team_id || t.id }))
          });
        } catch (err) {
          console.error('cl_get_entry_picks error:', err);
          return res.status(500).json({ error: 'Could not load picks' });
        }
      }

      // Consolidated here rather than its own /api/cl-sync.js file - a
      // separate file would have been a 13th serverless function, over
      // Vercel Hobby's 12-function cap, confirmed as the real cause of a
      // failed deployment. Same football-data.org sync + auto-scoring
      // logic, just living as an action within the one file already
      // well under the limit.
      if (action === 'cl_sync') {
        const FOOTBALL_DATA_TOKEN = process.env.FOOTBALL_DATA_TOKEN;
        if (!FOOTBALL_DATA_TOKEN) {
          return res.status(500).json({ error: 'FOOTBALL_DATA_TOKEN environment variable is not set.' });
        }
        const FOOTBALL_DATA_BASE = 'https://api.football-data.org/v4/competitions/CL';
        // Real bug fixed here: without an explicit season, football-data.org
        // silently defaulted to whatever it considered "current" at the
        // time - which returned the completed 2025-26 season's full,
        // finished match history instead of the real 2026-27 season.
        // "2026" here means the season STARTING in 2026 (i.e. 2026-27).
        const SEASON = '2026';
        const POINTS_BY_STAGE = { matchday: 3, r16: 6, qf: 8, sf: 10, final: 15 };
        const STAGE_TO_ROUND = { 'LAST_16': 'r16', 'QUARTER_FINALS': 'qf', 'SEMI_FINALS': 'sf', 'FINAL': 'final' };

        try {
          // Every logged-in user's page calls this every 2 minutes. Run the
          // full sync at most once every 90 seconds no matter how many
          // people are on the site - same shared timer the other syncs use.
          // Nothing is skipped for good: the next call after 90s does the
          // full sync (scores, points, auto-picks) exactly as before.
          const { data: lastClSync } = await masterDb.from('sync_debounce').select('last_synced_at').eq('sync_name', 'cl_sync').maybeSingle();
          if (lastClSync && lastClSync.last_synced_at) {
            const ageMs = Date.now() - new Date(lastClSync.last_synced_at).getTime();
            if (ageMs < 90000) return res.status(200).json({ success: true, skipped: true, reason: 'synced recently', age_seconds: Math.round(ageMs / 1000) });
          }
          await masterDb.from('sync_debounce').upsert({ sync_name: 'cl_sync', last_synced_at: new Date().toISOString() }, { onConflict: 'sync_name' });

          const { data: tournament } = await supabaseAdmin
            .schema('champions_league').from('tournaments').select('*')
            .order('created_at', { ascending: false }).limit(1).maybeSingle();
          if (!tournament) return res.status(200).json({ success: true, message: 'No champions_league tournament exists yet.' });

          const results = { teamsCreated: 0, matchesCreated: 0, matchesUpdated: 0, picksScored: 0 };

          // Real fix: the explicit ?season= param can 404 even after the
          // real draw has happened, if football-data.org hasn't
          // internally registered that season value for this competition
          // yet (confirmed live - a real request returned exactly this).
          // Falls back to their own "current" resolution, which should
          // now correctly point at 2026-27 since the real season has
          // genuinely begun.
          let teamsResponse = await fetch(`${FOOTBALL_DATA_BASE}/teams?season=${SEASON}`, { headers: { 'X-Auth-Token': FOOTBALL_DATA_TOKEN } });
          if (teamsResponse.status === 404) {
            teamsResponse = await fetch(`${FOOTBALL_DATA_BASE}/teams`, { headers: { 'X-Auth-Token': FOOTBALL_DATA_TOKEN } });
          }
          if (!teamsResponse.ok) {
            const errorText = await teamsResponse.text();
            return res.status(500).json({ error: `football-data.org teams error: ${teamsResponse.status} — ${errorText}` });
          }
          const teamsData = await teamsResponse.json();
          const realTeams = teamsData.teams || [];

          if (realTeams.length === 0) {
            return res.status(200).json({ success: true, message: 'No real teams available yet — league phase draw likely hasn\'t happened.', ...results });
          }

          const { data: existingTeams } = await supabaseAdmin.schema('champions_league').from('teams').select('id, name, external_team_id').eq('tournament_id', tournament.id).order('id', { ascending: true });
          // Real fix, confirmed live (Oct 2026): every club had ended up with
          // two rows, and this map used to keep whichever row the database
          // happened to return last - so a later sync could switch a club's
          // fixtures over to its other row, and picks saved against the
          // first row then never got scored. A club now always maps to the
          // row its fixtures already use (or the first row by id if it has
          // no fixtures yet), so the mapping can never flip.
          const { data: fixtureTeamRows } = await supabaseAdmin.schema('champions_league').from('matches').select('home_team_id, away_team_id').eq('tournament_id', tournament.id);
          const usedByFixtures = new Set();
          (fixtureTeamRows || []).forEach(m => { usedByFixtures.add(m.home_team_id); usedByFixtures.add(m.away_team_id); });
          const existingByExternalId = new Map();
          (existingTeams || []).filter(t => t.external_team_id).forEach(t => {
            const current = existingByExternalId.get(t.external_team_id);
            if (!current || (!usedByFixtures.has(current.id) && usedByFixtures.has(t.id))) existingByExternalId.set(t.external_team_id, t);
          });
          const placeholderTeams = (existingTeams || []).filter(t => t.name.startsWith('Team ') && !t.external_team_id);
          const teamIdMap = new Map();

          for (let i = 0; i < realTeams.length; i++) {
            const rt = realTeams[i];
            const existing = existingByExternalId.get(rt.id);
            if (existing) { teamIdMap.set(rt.id, existing.id); continue; }
            const placeholder = placeholderTeams[i];
            if (placeholder) {
              await supabaseAdmin.schema('champions_league').from('teams')
                .update({ name: rt.name, short_name: rt.tla || rt.shortName, crest_url: rt.crest, external_team_id: rt.id })
                .eq('id', placeholder.id);
              teamIdMap.set(rt.id, placeholder.id);
            } else {
              const { data: newTeam } = await supabaseAdmin.schema('champions_league').from('teams')
                .insert({ tournament_id: tournament.id, name: rt.name, short_name: rt.tla || rt.shortName, crest_url: rt.crest, external_team_id: rt.id })
                .select().single();
              if (newTeam) { teamIdMap.set(rt.id, newTeam.id); results.teamsCreated++; }
            }
          }

          // Real fix: neither ?season=2026 (404s - not yet registered)
          // nor no season at all (confirmed live - returned the wrong,
          // already-completed 2025-26 season's fixtures, dated Sept 2025)
          // reliably gets the right data here. An explicit date range,
          // anchored to the real 2026-27 league phase (Matchday 1 starts
          // 8 September 2026), doesn't depend on how the provider labels
          // or resolves "current" internally - genuinely robust either way.
          // Real fix: the previous range spanned almost a full year,
          // likely returning enough matches (league phase + placeholder
          // knockout fixtures) that processing them all in one request
          // exceeded Vercel's execution time limit (confirmed live - a
          // genuine 502, not a handled error, meaning the function itself
          // crashed/timed out). Narrowed to just the real league phase
          // window (confirmed running Sept 2026 - Jan 2027) - knockout
          // rounds don't exist yet regardless, and get synced later once
          // genuinely determined, same as this already handles.
          let matchesResponse = await fetch(`${FOOTBALL_DATA_BASE}/matches?dateFrom=2026-08-01&dateTo=2027-02-01`, { headers: { 'X-Auth-Token': FOOTBALL_DATA_TOKEN } });
          if (!matchesResponse.ok) {
            const errorText = await matchesResponse.text();
            return res.status(500).json({ error: `football-data.org matches error: ${matchesResponse.status} — ${errorText}`, ...results });
          }
          const matchesData = await matchesResponse.json();
          let realMatches = matchesData.matches || [];

          // Real gap fixed here, confirmed during code review: only the
          // league phase was ever fetched - knockout fixtures (R16, QF,
          // SF, final) had no path to ever sync in once genuinely
          // published. A single, wider request covering both periods was
          // deliberately avoided earlier - that's what caused the real,
          // confirmed timeout this session (too many matches processed
          // in one call). This keeps that narrower request as the
          // default, and only adds a second, separate fetch for the
          // knockout window once we're genuinely past the league phase's
          // real end date - before that, knockout fixtures don't exist
          // to fetch anyway, so there's no cost to checking.
          const leaguePhaseRealEnd = new Date('2027-01-29T00:00:00Z').getTime();
          if (Date.now() >= leaguePhaseRealEnd) {
            const knockoutResponse = await fetch(`${FOOTBALL_DATA_BASE}/matches?dateFrom=2027-02-01&dateTo=2027-07-01`, { headers: { 'X-Auth-Token': FOOTBALL_DATA_TOKEN } });
            if (knockoutResponse.ok) {
              const knockoutData = await knockoutResponse.json();
              realMatches = realMatches.concat(knockoutData.matches || []);
            } else {
              console.error(`[cl_sync] knockout fixture fetch failed: ${knockoutResponse.status}`);
            }
          }
          results.fixturesFromApi = realMatches.length;
          results.skippedNoTeamMapping = 0;
          results.skippedNoStage = 0;

          const { data: existingMatches } = await supabaseAdmin.schema('champions_league').from('matches').select('*').eq('tournament_id', tournament.id);
          const existingByExternalMatchId = new Map((existingMatches || []).filter(m => m.external_match_id).map(m => [m.external_match_id, m]));

          for (const fixture of realMatches) {
            const homeTeamId = teamIdMap.get(fixture.homeTeam?.id);
            const awayTeamId = teamIdMap.get(fixture.awayTeam?.id);
            if (!homeTeamId || !awayTeamId) { results.skippedNoTeamMapping++; continue; }

            const matchday = fixture.stage === 'LEAGUE_STAGE' ? fixture.matchday : null;
            const round = STAGE_TO_ROUND[fixture.stage] || null;
            if (!matchday && !round) { results.skippedNoStage++; continue; }

            const existing = existingByExternalMatchId.get(fixture.id);
            const matchFields = {
              tournament_id: tournament.id, matchday, round,
              home_team_id: homeTeamId, away_team_id: awayTeamId,
              kickoff_time: fixture.utcDate, external_match_id: fixture.id
            };

            if (existing) {
              // Only write when something actually changed (e.g. a kickoff
              // time moved). Rewriting all 144 unchanged rows on every sync
              // was ~38,000 pointless database writes a day.
              const sameTime = (a, b) => (!a && !b) || (!!a && !!b && new Date(a).getTime() === new Date(b).getTime());
              const changed =
                existing.tournament_id !== matchFields.tournament_id ||
                (existing.matchday ?? null) !== (matchFields.matchday ?? null) ||
                (existing.round ?? null) !== (matchFields.round ?? null) ||
                existing.home_team_id !== matchFields.home_team_id ||
                existing.away_team_id !== matchFields.away_team_id ||
                !sameTime(existing.kickoff_time, matchFields.kickoff_time) ||
                Number(existing.external_match_id) !== Number(matchFields.external_match_id);
              if (changed) {
                await supabaseAdmin.schema('champions_league').from('matches').update(matchFields).eq('id', existing.id);
                results.fixturesChanged = (results.fixturesChanged || 0) + 1;
              }
            } else {
              await supabaseAdmin.schema('champions_league').from('matches').insert(matchFields);
              results.matchesCreated++;
            }
          }

          // Real fix: the entry-deadline check relies on tournament.closes_at,
          // but that stayed permanently null until real fixtures existed -
          // there was no genuine Matchday 1 kickoff time to set it to. This
          // sets it automatically, once, the first time real Matchday 1
          // fixtures actually sync in - using the true earliest kickoff
          // across all of them, never overwriting it again afterward.
          if (!tournament.closes_at) {
            const { data: md1Matches } = await supabaseAdmin
              .schema('champions_league').from('matches').select('kickoff_time')
              .eq('tournament_id', tournament.id).eq('matchday', 1).not('kickoff_time', 'is', null);
            if (md1Matches && md1Matches.length > 0) {
              const earliestKickoff = md1Matches.reduce((min, m) => (!min || m.kickoff_time < min) ? m.kickoff_time : min, null);
              if (earliestKickoff) {
                await supabaseAdmin.schema('champions_league').from('tournaments')
                  .update({ closes_at: earliestKickoff }).eq('id', tournament.id);
              }
            }
          }

          const finishedFixtures = realMatches.filter(f => f.status === 'FINISHED' && f.score?.fullTime?.home !== null);
          const { data: currentMatches } = await supabaseAdmin.schema('champions_league').from('matches').select('*').eq('tournament_id', tournament.id).eq('status', 'upcoming');
          const upcomingByExternalMatchId = new Map((currentMatches || []).filter(m => m.external_match_id).map(m => [m.external_match_id, m]));

          for (const fixture of finishedFixtures) {
            const dbMatch = upcomingByExternalMatchId.get(fixture.id);
            if (!dbMatch) continue;

            const homeScore = fixture.score.fullTime.home;
            const awayScore = fixture.score.fullTime.away;
            const winnerTeamId = homeScore > awayScore ? dbMatch.home_team_id : awayScore > homeScore ? dbMatch.away_team_id : null;

            const { data: claimedRows } = await supabaseAdmin.schema('champions_league').from('matches')
              .update({ status: 'finished', home_score: homeScore, away_score: awayScore, winner_team_id: winnerTeamId })
              .eq('id', dbMatch.id).eq('status', 'upcoming').select('id');
            if (!claimedRows || claimedRows.length === 0) continue;
            results.matchesUpdated++;

            const stageKey = dbMatch.matchday ? 'matchday' : dbMatch.round;
            const winPoints = POINTS_BY_STAGE[stageKey] || 3;
            const matchFilter = dbMatch.matchday ? { matchday: dbMatch.matchday } : { round: dbMatch.round };

            const { data: relevantPicks } = await supabaseAdmin.schema('champions_league').from('picks').select('*')
              .match(matchFilter).in('team_id', [dbMatch.home_team_id, dbMatch.away_team_id]);

            for (const pick of (relevantPicks || [])) {
              const pickedWinner = pick.team_id === winnerTeamId;
              // Same fix as cl_admin_set_result - is_auto_pick was never
              // actually checked here either, so a deadline-missed random
              // auto-pick could score full points if it happened to win.
              let points = (pickedWinner && !pick.is_auto_pick) ? winPoints : 0;
              if (pickedWinner && !pick.is_auto_pick && ['qf', 'sf', 'final'].includes(dbMatch.round)
                  && pick.predicted_home_score === homeScore && pick.predicted_away_score === awayScore) {
                points += Math.round(winPoints / 2);
              }
              await supabaseAdmin.schema('champions_league').from('picks').update({ result: pickedWinner ? 'win' : 'loss', points_earned: points }).eq('id', pick.id);
              results.picksScored++;

              if (points > 0) {
                const { data: entryRow } = await supabaseAdmin.schema('champions_league').from('tournament_entries').select('entry_points').eq('id', pick.entry_id).maybeSingle();
                await supabaseAdmin.schema('champions_league').from('tournament_entries')
                  .update({ entry_points: (entryRow?.entry_points || 0) + points }).eq('id', pick.entry_id);
              }
            }
          }

          // ── Auto-pick: once a matchday/round's real kickoff has
          // passed, anyone who hasn't picked gets a random unused team
          // assigned automatically, so missing a deadline doesn't stall
          // them out of the tournament entirely. Auto-picks are flagged
          // and never earn real points even if they happen to win - same
          // proven design as the World Cup system this was built from,
          // since it was never a genuine choice.
          const { data: allMatches } = await supabaseAdmin.schema('champions_league').from('matches').select('*').eq('tournament_id', tournament.id);
          const stageKeys = new Set();
          (allMatches || []).forEach(m => { if (m.home_team_id && m.away_team_id) stageKeys.add(m.matchday ? `matchday-${m.matchday}` : `round-${m.round}`); });

          for (const stageKey of stageKeys) {
            const [kind, val] = stageKey.split('-');
            const stageMatches = (allMatches || []).filter(m => kind === 'matchday' ? m.matchday === parseInt(val) : m.round === val);
            const earliestKickoff = stageMatches.reduce((min, m) => (!min || (m.kickoff_time && m.kickoff_time < min)) ? m.kickoff_time : min, null);
            if (!earliestKickoff || new Date(earliestKickoff).getTime() > Date.now()) continue; // deadline hasn't passed yet

            const { data: allEntries } = await supabaseAdmin.schema('champions_league').from('tournament_entries').select('id').eq('tournament_id', tournament.id);
            const stageFilter = kind === 'matchday' ? { matchday: parseInt(val) } : { round: val };
            const { data: alreadyPickedRows } = await supabaseAdmin.schema('champions_league').from('picks').select('entry_id').match(stageFilter);
            const pickCountByEntry = {};
            (alreadyPickedRows || []).forEach(p => { pickCountByEntry[p.entry_id] = (pickCountByEntry[p.entry_id] || 0) + 1; });

            const stageTeamIds = [...new Set(stageMatches.flatMap(m => [m.home_team_id, m.away_team_id]))];
            // Real fix: league phase matchdays now allow up to 3 picks
            // each, not 1 - this used to treat anyone with even one
            // existing pick as fully done for the stage, silently
            // skipping the 1-2 further auto-picks they were still owed.
            const picksAllowedForThisStage = kind === 'matchday' ? 3 : 1;

            for (const entry of (allEntries || [])) {
              const alreadyHave = pickCountByEntry[entry.id] || 0;
              const stillOwed = picksAllowedForThisStage - alreadyHave;
              if (stillOwed <= 0) continue;

              const { data: entryPicks } = await supabaseAdmin.schema('champions_league').from('picks').select('team_id').eq('entry_id', entry.id);
              const usedTeamIds = new Set((entryPicks || []).map(p => p.team_id));
              let availableTeamIds = stageTeamIds.filter(id => !usedTeamIds.has(id));
              if (availableTeamIds.length === 0) continue; // genuinely nothing left to auto-pick from

              for (let i = 0; i < stillOwed && availableTeamIds.length > 0; i++) {
                const randomIdx = Math.floor(Math.random() * availableTeamIds.length);
                const randomTeamId = availableTeamIds[randomIdx];
                availableTeamIds = availableTeamIds.filter(id => id !== randomTeamId); // never auto-pick the same team twice in one stage
                await supabaseAdmin.schema('champions_league').from('picks').insert({
                  entry_id: entry.id, matchday: kind === 'matchday' ? parseInt(val) : null, round: kind === 'round' ? val : null,
                  team_id: randomTeamId, is_auto_pick: true
                });
                results.autoPicksAssigned = (results.autoPicksAssigned || 0) + 1;
              }
            }
          }

          return res.status(200).json({ success: true, ...results });
        } catch (err) {
          console.error('cl_sync error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'admin_list_tournaments_for_removal') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const [pred, lms, stock, fantasy] = await Promise.all([
          supabaseAdmin.schema('predictions').from('tournaments').select('id, name, status, current_entries'),
          supabaseAdmin.schema('lms').from('tournaments').select('id, name, status, current_entries'),
          supabaseAdmin.schema('stockmarket').from('tournaments').select('id, name, status, current_entries'),
          supabaseAdmin.schema('fantasy').from('tournaments').select('id, name, status, current_entries'),
        ]);
        const label = { predictions: 'Predictions', lms: 'Last Man Standing', stockmarket: 'Stock Market', fantasy: 'Fantasy' };
        const all = [
          ...(pred.data || []).map(t => ({ ...t, tournament_type: 'predictions', type_label: label.predictions })),
          ...(lms.data || []).map(t => ({ ...t, tournament_type: 'lms', type_label: label.lms })),
          ...(stock.data || []).map(t => ({ ...t, tournament_type: 'stockmarket', type_label: label.stockmarket })),
          ...(fantasy.data || []).map(t => ({ ...t, tournament_type: 'fantasy', type_label: label.fantasy })),
        ];
        return res.status(200).json({ tournaments: all });
      }

      if (action === 'admin_get_tournament_entrants') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_type, tournament_id } = req.body;
        if (!tournament_type || !tournament_id) return res.status(400).json({ error: 'tournament_type and tournament_id are required' });
        if (!['predictions', 'lms', 'stockmarket', 'fantasy'].includes(tournament_type)) {
          return res.status(400).json({ error: 'Invalid tournament_type' });
        }

        const { data: entries, error: entriesErr } = await supabaseAdmin
          .schema(tournament_type).from('tournament_entries').select('id, user_id').eq('tournament_id', tournament_id);
        if (entriesErr) return res.status(500).json({ error: entriesErr.message });

        const userIds = entries.map(e => e.user_id);
        const { data: users } = userIds.length > 0
          ? await usersByIds(supabaseAdmin, userIds, 'id, display_name, username, email')
          : { data: [] };
        const byId = {};
        (users || []).forEach(u => { byId[u.id] = u; });

        // Tournament details for the header (fee, pay-by date, close time)
        const tCols = tournament_type === 'stockmarket'
          ? 'id, name, status, entry_fee, payment_due_date, closes_at, is_test'
          : 'id, name, status, entry_fee, payment_due_date, closes_at';
        const { data: tInfo } = await supabaseAdmin.schema(tournament_type).from('tournaments').select(tCols).eq('id', tournament_id).maybeSingle();

        // Paid / unpaid per player for THIS tournament, using exactly the
        // same allocation as Payments & Bookkeeping (computeUserTournamentDues)
        // so the two screens always agree. A few users at a time.
        const payByUser = {};
        let duesByUser = {};
        try { duesByUser = await computeTournamentDuesForUsers(supabaseAdmin, [...new Set(userIds)]); } catch (e) { console.error('entrants dues error:', e); }
        [...new Set(userIds)].forEach(uid => {
          const dues = duesByUser[uid];
          const d = dues && dues.find(x => x.tournament_type === tournament_type && x.tournament_id === tournament_id);
          payByUser[uid] = d ? { fee: d.entry_fee, paid: Math.min(d.paid || 0, d.entry_fee || 0), outstanding: d.outstanding, covered: d.covered } : null;
        });

        const statusOf = p => !p ? 'unknown' : (p.fee || 0) === 0 ? 'free' : p.covered ? 'paid' : (p.paid > 0 ? 'part' : 'unpaid');
        return res.status(200).json({
          tournament: tInfo ? {
            name: tInfo.name, status: tInfo.status, entry_fee: (tInfo.is_test ? 0 : tInfo.entry_fee) || 0,
            payment_due_date: tInfo.payment_due_date || null, closes_at: tInfo.closes_at || null,
            overdue: !!(tInfo.payment_due_date && ukToday() > tInfo.payment_due_date)
          } : null,
          entrants: entries.map(e => {
            const p = payByUser[e.user_id];
            return {
              entry_id: e.id, user_id: e.user_id,
              display_name: byId[e.user_id]?.display_name || byId[e.user_id]?.username || 'Unknown',
              email: byId[e.user_id]?.email || '',
              pay_status: statusOf(p),
              paid: p ? p.paid : 0,
              outstanding: p ? p.outstanding : 0
            };
          })
        });
      }

      if (action === 'admin_remove_tournament_users') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_type, tournament_id, user_ids } = req.body;
        if (!tournament_type || !tournament_id || !Array.isArray(user_ids) || user_ids.length === 0) {
          return res.status(400).json({ error: 'tournament_type, tournament_id, and user_ids (array) are required' });
        }
        if (!['predictions', 'lms', 'stockmarket', 'fantasy'].includes(tournament_type)) {
          return res.status(400).json({ error: 'Invalid tournament_type' });
        }

        try {
          const { data: tournament, error: tourErr } = await supabaseAdmin
            .schema(tournament_type).from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
          if (tourErr) return res.status(500).json({ error: tourErr.message });
          if (!tournament) return res.status(404).json({ error: 'Tournament not found' });

          // Stock Market specifically flagged as risky — once the market
          // is live, a user's squad value is woven into the zero-sum pot,
          // their players count toward other entries' ownership caps, and
          // they may be mid-matchup against a real opponent this week.
          // Removing them cleanly at that point isn't a simple delete —
          // blocking it here rather than attempting something that could
          // silently corrupt the pot, matching the exact concern raised.
          if (tournament_type === 'stockmarket' && tournament.status !== 'upcoming') {
            return res.status(409).json({
              error: 'This Stock Market tournament is already live. Removing a user now would affect the zero-sum pot, ownership caps, and this week\'s matchups — this isn\'t supported yet. Users can only be safely removed from a Stock Market tournament while it\'s still in the drafting phase.'
            });
          }

          for (const targetUserId of user_ids) {
            // Same real gap this was built to fix — delete the entry_fee
            // charge entirely (never genuinely collected), not a refund.
            await supabaseAdmin.from('wallet_transactions').delete()
              .eq('user_id', targetUserId).eq('tournament_id', tournament_id).eq('tournament_type', tournament_type).eq('type', 'entry_fee');

            if (tournament_type === 'predictions') {
              // Confirmed directly against the real schema: predictions,
              // prediction_history, and gameweek_summary all lack a
              // tournament_id column entirely — only tournament_entries
              // genuinely has one. Predictions aren't tournament-scoped
              // the way the other 3 types are. So those shared rows are
              // only cleared when this is the player's ONLY predictions
              // tournament - otherwise removing them from one tournament
              // would wipe their picks/points in another they're still in.
              const { count: otherPredEntries } = await supabaseAdmin
                .schema('predictions').from('tournament_entries').select('id', { count: 'exact', head: true })
                .eq('user_id', targetUserId).neq('tournament_id', tournament_id);
              if (!otherPredEntries) {
                await supabaseAdmin.schema('predictions').from('predictions').delete().eq('user_id', targetUserId);
                await supabaseAdmin.schema('predictions').from('prediction_history').delete().eq('user_id', targetUserId);
                await supabaseAdmin.schema('predictions').from('gameweek_summary').delete().eq('user_id', targetUserId);
              }
              await supabaseAdmin.schema('predictions').from('tournament_entries').delete().eq('user_id', targetUserId).eq('tournament_id', tournament_id);
            } else if (tournament_type === 'lms') {
              await supabaseAdmin.schema('lms').from('picks').delete().eq('user_id', targetUserId).eq('tournament_id', tournament_id);
              await supabaseAdmin.schema('lms').from('tournament_entries').delete().eq('user_id', targetUserId).eq('tournament_id', tournament_id);
            } else if (tournament_type === 'fantasy') {
              await supabaseAdmin.schema('fantasy').from('entry_gameweek_history').delete().eq('user_id', targetUserId).eq('tournament_id', tournament_id);
              await supabaseAdmin.schema('fantasy').from('tournament_entries').delete().eq('user_id', targetUserId).eq('tournament_id', tournament_id);
            } else if (tournament_type === 'stockmarket') {
              // Only reachable when status === 'upcoming' (still drafting,
              // no real money interdependency yet) — genuinely safe here.
              const { data: entry } = await supabaseAdmin
                .schema('stockmarket').from('tournament_entries').select('id').eq('user_id', targetUserId).eq('tournament_id', tournament_id).maybeSingle();
              if (entry) {
                await supabaseAdmin.schema('stockmarket').from('transactions').delete().eq('entry_id', entry.id);
                await supabaseAdmin.schema('stockmarket').from('player_gw_history').delete().eq('entry_id', entry.id);
              }
              await supabaseAdmin.schema('stockmarket').from('tournament_entries').delete().eq('user_id', targetUserId).eq('tournament_id', tournament_id);
            }
          }

          const { count: remainingCount } = await supabaseAdmin
            .schema(tournament_type).from('tournament_entries').select('id', { count: 'exact', head: true }).eq('tournament_id', tournament_id);

          // Stock Market's tournaments table genuinely has no prize_pool
          // column at all — confirmed directly, not assumed. Its "prize
          // pool" is computed on the frontend from entries × entry_fee,
          // so only current_entries needs updating there.
          const updatePayload = { current_entries: remainingCount || 0 };
          let newPrizePool = null;
          if (tournament_type !== 'stockmarket') {
            newPrizePool = (remainingCount || 0) * (tournament.entry_fee || 0);
            if (tournament_type === 'lms') {
              const { data: lmsT } = await supabaseAdmin.schema('lms').from('tournaments').select('*').eq('id', tournament_id).maybeSingle();
              if (lmsT && lmsT.restart_of) newPrizePool = await lmsPotFor(supabaseAdmin, lmsT);
            }
            updatePayload.prize_pool = newPrizePool;
          }
          await supabaseAdmin.schema(tournament_type).from('tournaments').update(updatePayload).eq('id', tournament_id);

          return res.status(200).json({ success: true, removed: user_ids.length, remaining_entries: remainingCount || 0, new_prize_pool: newPrizePool });
        } catch (err) {
          console.error('admin_remove_tournament_users error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'stockmarket_delete_single_tournament') {
        const { data: delCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!delCaller || !delCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const targetTournamentId = req.body.tournament_id;
        if (!targetTournamentId) return res.status(400).json({ error: 'tournament_id is required' });

        try {
          // Confirmed real: every one of these tables has its own direct
          // tournament_id column, so this is a genuinely scoped delete —
          // only rows belonging to this specific tournament, nothing else
          // in this schema and nothing in any other tournament type at
          // all. Children deleted before the tournaments row itself.
          const stockTables = TOURNAMENT_SCHEMA_TABLES.stockmarket;
          const deletedCounts = {};
          for (const table of stockTables) {
            if (table === 'tournaments') continue; // deleted last, below
            const pkColumn = TOURNAMENT_TABLE_PK_OVERRIDES[`stockmarket.${table}`] || 'id';
            const { error: delErr, count } = await supabaseAdmin
              .schema('stockmarket').from(table).delete({ count: 'exact' }).eq('tournament_id', targetTournamentId);
            if (delErr) {
              console.error(`stockmarket_delete_single_tournament failed on ${table}:`, delErr.message);
              return res.status(500).json({ error: `Failed while clearing ${table}: ${delErr.message}` });
            }
            deletedCounts[table] = count ?? 0;
          }

          const { error: tourErr, count: tourCount } = await supabaseAdmin
            .schema('stockmarket').from('tournaments').delete({ count: 'exact' }).eq('id', targetTournamentId);
          if (tourErr) return res.status(500).json({ error: `Failed to delete the tournament itself: ${tourErr.message}` });
          deletedCounts.tournaments = tourCount ?? 0;

          return res.status(200).json({ success: true, deleted: deletedCounts });
        } catch (err) {
          console.error('stockmarket_delete_single_tournament error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'full_platform_reset') {
        const { data: resetCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!resetCaller || !resetCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        if (req.body.confirm_phrase !== 'RESET EVERYTHING') {
          return res.status(400).json({ error: 'Type the exact phrase "RESET EVERYTHING" to confirm.' });
        }

        try {
          const deletedCounts = {};

          // Every tournament schema, every table — same list the single-
          // schema wipe action above already uses, just looped over all 4.
          for (const tType of Object.keys(TOURNAMENT_SCHEMA_TABLES)) {
            for (const table of TOURNAMENT_SCHEMA_TABLES[tType]) {
              const pkColumn = TOURNAMENT_TABLE_PK_OVERRIDES[`${tType}.${table}`] || 'id';
              const { error: delErr, count } = await supabaseAdmin
                .schema(tType).from(table).delete({ count: 'exact' }).not(pkColumn, 'is', null);
              deletedCounts[`${tType}.${table}`] = delErr ? `error: ${delErr.message}` : (count ?? 0);
            }
          }

          // Wallet — real "Enter Now" clicks genuinely charge this, so a
          // tournament-data-only wipe would leave fake charges behind.
          const { error: walletErr, count: walletCount } = await supabaseAdmin
            .from('wallet_transactions').delete({ count: 'exact' }).not('id', 'is', null);
          deletedCounts['wallet_transactions'] = walletErr ? `error: ${walletErr.message}` : (walletCount ?? 0);

          // Admin broadcast messages — genuine leftover test/announcement
          // content confirmed sitting here indefinitely with no other
          // reset path ever touching it.
          const { error: adminMsgErr, count: adminMsgCount } = await supabaseAdmin
            .from('admin_messages').delete({ count: 'exact' }).not('id', 'is', null);
          deletedCounts['admin_messages'] = adminMsgErr ? `error: ${adminMsgErr.message}` : (adminMsgCount ?? 0);

          // Platform event log (the admin alert banner) — confirmed live,
          // real confusion: errors from a bug already fixed kept showing
          // on this banner across every reset since, since nothing else
          // ever cleared it. Lives outside every tournament schema, so
          // needs its own explicit delete here.
          const { error: eventLogErr, count: eventLogCount } = await supabaseAdmin
            .from('platform_event_log').delete({ count: 'exact' }).not('id', 'is', null);
          deletedCounts['platform_event_log'] = eventLogErr ? `error: ${eventLogErr.message}` : (eventLogCount ?? 0);

          // Legacy leaderboard field, confirmed disconnected from real
          // scoring but still worth zeroing so nothing stale shows anywhere.
          await supabaseAdmin.from('users').update({ total_points: 0, correct_scores: 0, current_streak: 0 }).not('id', 'is', null);

          // Master database — matches, stats, and every player's season
          // columns, back to a genuine blank slate across the whole season.
          await masterDb.from('matches').update({ status: 'upcoming', home_score: null, away_score: null, result: null }).gte('gameweek', 1).lte('gameweek', 38);
          const { error: statsErr, count: statsCount } = await masterDb.from('player_gameweek_stats').delete({ count: 'exact' }).gte('gameweek', 1).lte('gameweek', 38);
          deletedCounts['player_gameweek_stats'] = statsErr ? `error: ${statsErr.message}` : (statsCount ?? 0);
          const { error: histErr, count: histCount } = await masterDb.from('player_gameweek_history').delete({ count: 'exact' }).gte('gameweek', 1).lte('gameweek', 38);
          deletedCounts['player_gameweek_history'] = histErr ? `error: ${histErr.message}` : (histCount ?? 0);
          await masterDb.from('players').update({
            total_points: 0, event_points: 0, goals_scored: 0, assists: 0, yellow_cards: 0, red_cards: 0,
            clean_sheets: 0, goals_conceded: 0, saves: 0, minutes: 0, bonus: 0, bps: 0, form: 0, points_per_game: 0
          }).not('id', 'is', null);

          // Clock back to GW1, polling paused — deliberately safe default
          // regardless of whether this is a testing reset or a genuine
          // pre-launch clean slate. Turn polling back on explicitly
          // afterward once everything's confirmed ready.
          await masterDb.from('master_clock').update({ current_gameweek: 1, last_finalised_gameweek: 0, polling_paused: true }).eq('id', 'current');

          return res.status(200).json({ success: true, deleted: deletedCounts });
        } catch (err) {
          console.error('full_platform_reset error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Pushes the admin guide doc (markdown, base64-embedded so there's
      // no escaping risk) into Supabase Storage, where the Info button on
      // the admin page fetches and displays it. Re-run this any time the
      // guide content changes — upsert means it just overwrites.
      if (action === 'upload_admin_guide') {
        const { data: guideCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!guideCaller || !guideCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const guideBase64 = 'IyBBZG1pbiBQYW5lbCDigJQgV2hhdCBFdmVyeXRoaW5nIEFjdHVhbGx5IERvZXMKCiMjIEZpcnN0LVRpbWUgUmVhbCBMYXVuY2gg4oCUIHRoZSBleGFjdCBvcmRlcgoKVGhpcyBpcyB0aGUgc2VxdWVuY2UgZm9yIGdvaW5nIGxpdmUgd2l0aCByZWFsIHVzZXJzLCBmcm9tIGEgZ2VudWluZWx5IGNsZWFuIHNsYXRlLiBFdmVyeXRoaW5nIGJlbG93IHRoaXMgaXMgcmVmZXJlbmNlIG1hdGVyaWFsIGZvciB3aGF0IGVhY2ggaW5kaXZpZHVhbCB0b29sIGRvZXMg4oCUIGNvbWUgYmFjayB0byB0aGlzIHNlY3Rpb24gd2hlbmV2ZXIgeW91J3JlIHN0YXJ0aW5nIGEgZnJlc2ggcmVhbCBzZWFzb24uCgojIyMgU3RlcCAwIOKAlCBDbGVhbiBzbGF0ZQpCZWZvcmUgYW55dGhpbmcgZWxzZSwgbWFrZSBzdXJlIG5vIHRlc3QgZGF0YSBpcyBsZWZ0IG92ZXIg4oCUIG5vIHRlc3QgdG91cm5hbWVudHMsIG5vIGZha2UgYWNjb3VudHMsIG5vIGZhYnJpY2F0ZWQgbWF0Y2ggcmVzdWx0cyBzaXR0aW5nIGluIHRoZSBkYXRhYmFzZS4gSWYgeW91J3ZlIGJlZW4gdGVzdGluZywgdXNlICoqRnVsbCBQbGF0Zm9ybSBSZXNldCoqICh0b3Agb2YgdGhlIFRlc3RpbmcgVG9vbHMgc2VjdGlvbikgdG8gd2lwZSBldmVyeXRoaW5nIGluIG9uZSBjbGljay4gU2tpcCB0aGlzIHN0ZXAgZW50aXJlbHkgaWYgdGhpcyBpcyBnZW51aW5lbHkgdGhlIGZpcnN0IHRpbWUgYW55b25lJ3MgdG91Y2hlZCB0aGUgcGxhdGZvcm0uCgojIyMgU3RlcCAxIOKAlCBHZXQgcmVhbCBkYXRhIGluCjEuICoqU3luYyBFdmVyeXRoaW5nKiogKFNlY3Rpb24gMSBvZiB0aGUgcGFnZSkg4oCUIHB1bGxzIHJlYWwgcGxheWVycywgZml4dHVyZXMsIGFuZCBsaXZlIHNjb3JlcyBmcm9tIEZQTCBpbiBvbmUgY2xpY2suIFRoaXMgaGFzIHRvIGhhcHBlbiBiZWZvcmUgYW55dGhpbmcgZWxzZSwgc2luY2UgZXZlcnkgdG91cm5hbWVudCB0eXBlIHJlYWRzIGZyb20gdGhpcyBzYW1lIHJlYWwgZGF0YS4KMi4gQ2hlY2sgKipDdXJyZW50IFN0YXR1cyoqIChTZWN0aW9uIDIpIHRvIGNvbmZpcm0gcmVhbCBtYXRjaGVzIGFuZCBwbGF5ZXJzIGFjdHVhbGx5IHBvcHVsYXRlZCDigJQgIlRvdGFsIE1hdGNoZXMgaW4gREIiIHNob3VsZCBzaG93IGEgcmVhbCBudW1iZXIsIG5vdCB6ZXJvLgoKIyMjIFN0ZXAgMiDigJQgU2V0IHRoZSBjbG9jaywgdHVybiBwb2xsaW5nIG9uCjMuIEluICoqR2FtZSBXZWVrcyoqIChTZWN0aW9uIDIpLCB1c2UgIm1hbnVhbGx5IGp1bXAgdG8gYSBzcGVjaWZpYyBnYW1ld2VlayIgdG8gc2V0IHRoZSBjbG9jayB0byB3aGljaGV2ZXIgZ2FtZXdlZWsgdGhlIHNlYXNvbiBpcyBhY3R1YWxseSBzdGFydGluZyBmcm9tICh1c3VhbGx5IEdXMSkuCjQuIENoZWNrICoqUGF1c2UgTGl2ZSBQb2xsaW5nKiogKFNlY3Rpb24gMikg4oCUIG1ha2Ugc3VyZSBpdCBzYXlzICoqcG9sbGluZyBpcyBPTioqLCBub3QgcGF1c2VkLiBUaGlzIHRvZ2dsZSBvbmx5IGV2ZXIgZ2V0cyBwYXVzZWQgZGVsaWJlcmF0ZWx5IGZvciB0ZXN0aW5nOyBmb3IgcmVhbCB1c2VycywgcmVhbCBsaXZlIGRhdGEgbmVlZHMgdG8gZmxvdyBpbiBhdXRvbWF0aWNhbGx5LgoKIyMjIFN0ZXAgMyDigJQgTGF1bmNoIGVhY2ggdG91cm5hbWVudAo1LiBVc2UgKipMYXVuY2ggVG91cm5hbWVudCoqIChTZWN0aW9uIDEpIG9uY2UgZm9yIGVhY2ggdG91cm5hbWVudCB0eXBlIHlvdSB3YW50IHJ1bm5pbmcg4oCUIFByZWRpY3Rpb25zLCBMTVMsIFN0b2NrIE1hcmtldCwgRmFudGFzeS4gU2V0IHRoZSByZWFsIGVudHJ5IGZlZSBhbmQgdGhlIHJlYWwgZ2FtZXdlZWsgcmFuZ2UgZm9yIGVhY2ggYXMgeW91IGdvLgo2LiBJZiBTdG9jayBNYXJrZXQgaXMgb25lIG9mIHRoZW0sIGFsc28gc2V0IHVwICoqU3RvY2sgTWFya2V0IOKAlCBSZWxlZ2F0aW9uIFN0YWdlcyoqIChTZWN0aW9uIDEpIGJlZm9yZSBpdHMgZHJhZnQgd2luZG93IGNsb3NlcyDigJQgdGhpcyBkZWZpbmVzIHRoZSB3aG9sZSBzZWFzb24ncyByZWxlZ2F0aW9uIHNjaGVkdWxlIGFuZCBjYW4ndCBlYXNpbHkgYmUgY2hhbmdlZCBvbmNlIGVudHJpZXMgc3RhcnQgcmVseWluZyBvbiBpdC4KCiMjIyBTdGVwIDQg4oCUIEZpbmFsIGNoZWNrIGJlZm9yZSBvcGVuaW5nIHRoZSBkb29ycwo3LiBMb29rIGF0ICoqQ3VycmVudCBTdGF0dXMqKiBvbmUgbW9yZSB0aW1lIOKAlCBjb25maXJtIHRoZSBnYW1ld2VlaywgZGVhZGxpbmUsIGFuZCBtYXRjaCBjb3VudHMgYWxsIGxvb2sgcmlnaHQuCjguIENvbmZpcm0gdGhlICoqVGVzdGluZyBUb29scyoqIHNlY3Rpb24gYXQgdGhlIGJvdHRvbSBvZiB0aGUgcGFnZSBoYXMgZ2VudWluZWx5IGJlZW4gcmVtb3ZlZCBmcm9tIHRoZSByZWFsIGRlcGxveW1lbnQgKG5vdCBqdXN0IGlnbm9yZWQpIOKAlCBldmVyeSB0b29sIGluIGl0IGZhYnJpY2F0ZXMgZmFrZSBkYXRhLCBhbmQgbm9uZSBvZiBpdCBzaG91bGQgZXhpc3Qgd2hlcmUgcmVhbCB1c2VycyBjb3VsZCBldmVyIHJlYWNoIGl0LgoKIyMjIFN0ZXAgNSDigJQgT3BlbiBpdCB1cApSZWFsIHVzZXJzIGNhbiBub3cgcmVnaXN0ZXIgYW5kIGVudGVyLiBGcm9tIGhlcmUgb24sIHlvdXIgZGF5LXRvLWRheSB0b29sIGlzIGp1c3QgKipHYW1lIFdlZWtzIOKGkiBBZHZhbmNlIHRvIE5leHQgR2FtZXdlZWsqKiwgb25jZSBwZXIgZ2FtZXdlZWssIGFmdGVyIHRoZSByZWFsIG1hdGNoZXMgaGF2ZSBhY3R1YWxseSBmaW5pc2hlZC4KCi0tLQoKQSBwbGFpbi1sYW5ndWFnZSB3YWxrdGhyb3VnaCBvZiBldmVyeSB0b29sIG9uIHRoZSBhZG1pbiBwYWdlLCBpbiB0aGUgb3JkZXIgdGhleSBub3cgYXBwZWFyLgoKLS0tCgojIyAxLiBTZXR1cCDigJQgb25lLXRpbWUgb3Igb2NjYXNpb25hbAoKKipTeW5jIEZpeHR1cmVzIGZyb20gRlBMKioKUHVsbHMgdGhlIHJlYWwgUHJlbWllciBMZWFndWUgZml4dHVyZSBsaXN0ICh3aG8ncyBwbGF5aW5nIHdobywgd2hlbikgZnJvbSB0aGUgb2ZmaWNpYWwgRmFudGFzeSBQcmVtaWVyIExlYWd1ZSBmZWVkIGludG8geW91ciBkYXRhYmFzZS4gWW91J2QgcnVuIHRoaXMgb25jZSBhdCB0aGUgc3RhcnQgb2YgYSBzZWFzb24sIGFuZCBhZ2FpbiBpZiB0aGUgc2NoZWR1bGUgY2hhbmdlcyAocG9zdHBvbmVtZW50cywgcmVhcnJhbmdlZCBnYW1lcykuCgoqKlN5bmMgRXZlcnl0aGluZyoqCkEgc2hvcnRjdXQgdGhhdCBkb2VzIHRocmVlIHRoaW5ncyBpbiBvbmUgY2xpY2s6IHN5bmNzIHBsYXllcnMsIGZpeHR1cmVzLCBhbmQgbGl2ZSBzY29yZXMgdG9nZXRoZXIuIFRoZSBmYXN0ZXN0IHdheSB0byBqdXN0ICJnZXQgZXZlcnl0aGluZyB1cCB0byBkYXRlIHJpZ2h0IG5vdyIgd2l0aG91dCBjbGlja2luZyB0aHJlZSBzZXBhcmF0ZSBidXR0b25zLgoKKipMYXVuY2ggVG91cm5hbWVudCoqCkNyZWF0ZXMgYSBicmFuZCBuZXcgdG91cm5hbWVudCDigJQgcGljayB0aGUgdHlwZSAoUHJlZGljdGlvbnMsIExNUywgU3RvY2sgTWFya2V0LCBGYW50YXN5KSwgZ2l2ZSBpdCBhIG5hbWUsIHNldCB0aGUgZW50cnkgZmVlLCBhbmQgc2V0IHdoaWNoIGdhbWV3ZWVrcyBpdCBydW5zIGFjcm9zcy4gVGhpcyBpcyBob3cgeW91IGFjdHVhbGx5IHN0YXJ0IGEgcmVhbCBjb21wZXRpdGlvbi4KCioqU3RvY2sgTWFya2V0IOKAlCBSZWxlZ2F0aW9uIFN0YWdlcyoqCk9ubHkgcmVsZXZhbnQgaWYgeW91J3JlIHJ1bm5pbmcgU3RvY2sgTWFya2V0LiBMZXRzIHlvdSBjb25maWd1cmUgdXAgdG8gOCBjaGVja3BvaW50cyBkdXJpbmcgdGhlIHNlYXNvbiB3aGVyZSB0aGUgbG93ZXN0LXJhbmtlZCBwbGF5ZXJzIGdldCBjdXQgYW5kIHRoZWlyIG1vbmV5IGdldHMgcmVkaXN0cmlidXRlZCB0byBldmVyeW9uZSBsZWZ0LiBZb3Ugc2V0IHRoaXMgdXAgb25jZSB3aGVuIHlvdSBsYXVuY2ggYSBTdG9jayBNYXJrZXQgdG91cm5hbWVudCwgYmVmb3JlIGl0IGdvZXMgbGl2ZS4KCi0tLQoKIyMgMi4gRGF5LXRvLURheSBPcGVyYXRpb25zIOKAlCB3aGF0IHlvdSdsbCBhY3R1YWxseSB0b3VjaCBkdXJpbmcgYSBsaXZlIGdhbWV3ZWVrCgoqKkN1cnJlbnQgU3RhdHVzKioKQSBkYXNoYm9hcmQgc2hvd2luZyB3aGVyZSB0aGluZ3Mgc3RhbmQgcmlnaHQgbm93IOKAlCBjdXJyZW50IGdhbWV3ZWVrLCBkZWFkbGluZSwgdG90YWwgbWF0Y2hlcywgdG90YWwgcHJlZGljdGlvbnMuIEp1c3QgZm9yIGNoZWNraW5nLCBkb2Vzbid0IGRvIGFueXRoaW5nIG9uIGl0cyBvd24uIENsaWNrIFJlZnJlc2ggdG8gdXBkYXRlIGl0LgoKKipHYW1lIFdlZWtzKioKVGhlIG1vc3QgaW1wb3J0YW50IHRvb2wgb24gdGhlIHBhZ2UuIFNob3dzIHRoZSBjdXJyZW50IGdhbWV3ZWVrIGFuZCBob3cgbWFueSBvZiBpdHMgbWF0Y2hlcyBoYXZlIGZpbmlzaGVkLiBUaGUgYmlnIGdyZWVuICoqIkFkdmFuY2UgdG8gTmV4dCBHYW1ld2VlayIqKiBidXR0b24gaXMgd2hhdCB5b3UgcHJlc3Mgb25jZSBhIGdhbWV3ZWVrIGlzIGdlbnVpbmVseSBkb25lIOKAlCBpdCBzZXR0bGVzIGV2ZXJ5b25lJ3MgcG9pbnRzL3BpY2tzL3BvcnRmb2xpb3MgZm9yIGV2ZXJ5IHRvdXJuYW1lbnQgdHlwZSBhbmQgbW92ZXMgZXZlcnl0aGluZyBmb3J3YXJkIHRvIHRoZSBuZXh0IGdhbWV3ZWVrLiBUaGVyZSdzIGFsc28gYSAibWFudWFsbHkganVtcCB0byBhIHNwZWNpZmljIGdhbWV3ZWVrIiBvcHRpb24gZm9sZGVkIGF3YXkgdW5kZXJuZWF0aCwgZm9yIGNvcnJlY3RpbmcgYSBtaXN0YWtlIOKAlCBzYWZlIHRvIHVzZSwgbm90aGluZyBnZXRzIGxvc3QgYnkgbW92aW5nIHRoZSBwb2ludGVyIGJhY2sgYW5kIGZvcnRoLgoKKipMaXZlIE1hdGNoIFN0YXR1cyoqClNob3dzIHdoYXQncyBjdXJyZW50bHkgbGl2ZS9maW5pc2hlZC91cGNvbWluZyBhY3Jvc3MgcmVhbCBtYXRjaGVzLiBDbGljayBSZWZyZXNoIHRvIGNoZWNrLgoKKipQYXVzZSBMaXZlIFBvbGxpbmcqKgpBIHNhZmV0eSBzd2l0Y2guIFdoaWxlIHBhdXNlZCwgdGhlIGFwcCBzdG9wcyBwdWxsaW5nIHJlYWwgbGl2ZSBkYXRhIGF1dG9tYXRpY2FsbHkgaW4gdGhlIGJhY2tncm91bmQuIFlvdSdkIHVzZSB0aGlzIGlmIHlvdSBldmVyIG5lZWQgdG8gZnJlZXplIHRoaW5ncyDigJQgZm9yIGluc3RhbmNlIHdoaWxlIG1hbnVhbGx5IGZpeGluZyBzb21ldGhpbmcg4oCUIHNvIHJlYWwgaW5jb21pbmcgZGF0YSBkb2Vzbid0IG92ZXJ3cml0ZSB3aGF0IHlvdSdyZSB3b3JraW5nIG9uLiAqKkFsd2F5cyBtYWtlIHN1cmUgdGhpcyBpcyBzd2l0Y2hlZCBiYWNrIG9uKiogb25jZSByZWFsIG1hdGNoZXMgYXJlIGhhcHBlbmluZywgb3RoZXJ3aXNlIHNjb3Jlcy9wb2ludHMgd29uJ3QgdXBkYXRlIGF1dG9tYXRpY2FsbHkuCgoqKkhpc3RvcmljYWwgR2FtZXdlZWsgU3luYyoqClB1bGxzIGEgKnJlYWwqIGdhbWV3ZWVrJ3MgYWN0dWFsIHJlc3VsdHMgZnJvbSB0aGUgRlBMIGZlZWQsIGZvciBnYW1ld2Vla3MgdGhhdCBoYXZlIGFscmVhZHkgaGFwcGVuZWQuIE1haW5seSB1c2VmdWwgaWYgeW91IGV2ZXIgbmVlZCB0byBiYWNrZmlsbCBvciByZS1jaGVjayBzb21ldGhpbmcgZnJvbSBlYXJsaWVyIGluIHRoZSBzZWFzb24gdXNpbmcgZ2VudWluZSBoaXN0b3JpY2FsIGRhdGEuCgotLS0KCiMjIDMuIFRyb3VibGVzaG9vdGluZyAmIENvcnJlY3Rpb25zIOKAlCBmb3Igd2hlbiBzb21ldGhpbmcgbmVlZHMgYSBtYW51YWwgZml4CgoqKk1hbnVhbCBTY29yZSBFbnRyeSoqCkxldHMgeW91IG1hbnVhbGx5IHR5cGUgaW4gYSBtYXRjaCBzY29yZSBhbmQgbWFyayBpdCBmaW5pc2hlZC9saXZlL3VwY29taW5nIHlvdXJzZWxmLCBpbnN0ZWFkIG9mIHdhaXRpbmcgZm9yIHRoZSBhdXRvbWF0aWMgc3luYy4gVXNlIHRoaXMgaWYgdGhlIHJlYWwgRlBMIGZlZWQgaXMgbGF0ZSwgd3JvbmcsIG9yIGRvd24sIGFuZCB5b3UgbmVlZCB0byBnZXQgYSByZXN1bHQgaW4gc28gUHJlZGljdGlvbnMvcG9pbnRzIGNhbiBzZXR0bGUuICooSnVzdCBmaXhlZCB0aGlzIHNlc3Npb24g4oCUIGl0IHdhcyBwb2ludGluZyBhdCB0aGUgd3JvbmcgZGF0YWJhc2UgYW5kIGhhZCBuZXZlciBhY3R1YWxseSB3b3JrZWQuKSoKCioqVG91cm5hbWVudCBQb2ludHMqKgpBICJqdXN0IHJlY2FsY3VsYXRlIGV2ZXJ5dGhpbmcgZnJvbSBzY3JhdGNoIiBidXR0b24uIElmIHNvbWVvbmUncyBwb2ludHMgZXZlciBsb29rIHdyb25nIG9yIGluY29uc2lzdGVudCwgdGhpcyByZS1ydW5zIHRoZSByZWFsIHNjb3JpbmcgbG9naWMgYWNyb3NzIGV2ZXJ5IGZpbmlzaGVkIGdhbWV3ZWVrIGFuZCBmaXhlcyBhbnkgZHJpZnQuICooQWxzbyBqdXN0IGZpeGVkIHRoaXMgc2Vzc2lvbiBmb3IgdGhlIHNhbWUgcmVhc29uIGFzIGFib3ZlLikqCgoqKlRvdXJuYW1lbnQgRGF0YSBJbnNwZWN0b3IgJiBEZWxldGUqKgpMZXRzIHlvdSBsb29rIGF0IGV4YWN0bHkgaG93IG11Y2ggZGF0YSBleGlzdHMgZm9yIGEgZ2l2ZW4gdG91cm5hbWVudCB0eXBlIChob3cgbWFueSBlbnRyaWVzLCBwcmVkaWN0aW9ucywgZXRjLiksIGFuZCBpZiBnZW51aW5lbHkgbmVlZGVkLCB3aXBlIGFsbCBvZiBpdCBjbGVhbi4gVGhpcyBpcyBhIHJlYWwgInVuZG8gZXZlcnl0aGluZyBmb3IgdGhpcyB0b3VybmFtZW50IHR5cGUiIGJ1dHRvbiDigJQgdXNlIGNhcmVmdWxseSwgaXQncyBub3QgcmV2ZXJzaWJsZS4KCioqU3RvY2sgTWFya2V0IFplcm8tU3VtIEF1ZGl0KioKU3BlY2lmaWNhbGx5IGZvciBTdG9jayBNYXJrZXQg4oCUIGNoZWNrcyB0aGF0IHRoZSBtb25leSBnZW51aW5lbHkgYmFsYW5jZXM6IGRvZXMgZXZlcnlvbmUncyBwb3J0Zm9saW8gdmFsdWUgYWRkIHVwIHRvIGV4YWN0bHkgd2hhdCBpdCBzaG91bGQsIGFuZCBkaWQgZXZlcnkgc2luZ2xlIHBsYXllcidzIGdhaW5zL2xvc3NlcyBnZXQgY2FsY3VsYXRlZCBjb3JyZWN0bHk/IEEgZmluYW5jaWFsIGludGVncml0eSBjaGVjaywgd29ydGggcnVubmluZyBwZXJpb2RpY2FsbHkgdG8gY29uZmlybSBub3RoaW5nJ3MgbGVha2luZy4KCioqU3RvY2sgTWFya2V0IOKAlCBGdWxsIERhdGEgRXhwb3J0KioKRG93bmxvYWRzIGEgZnVsbCBzcHJlYWRzaGVldCBvZiBldmVyeW9uZSdzIFN0b2NrIE1hcmtldCBhY3Rpdml0eSDigJQgZXZlcnkgcGxheWVyJ3MgdmFsdWUgaGlzdG9yeSwgZXZlcnkgdHJhbnNhY3Rpb24uIFVzZWZ1bCBmb3IgcmVjb3JkLWtlZXBpbmcgb3IgaWYgeW91IGV2ZXIgbmVlZCB0byByZXZpZXcgc29tZXRoaW5nIGluIGRldGFpbCBvdXRzaWRlIHRoZSBhcHAuCgotLS0KCiMjIDQuIENvbnRlbnQgTWFpbnRlbmFuY2Ug4oCUIG9uZ29pbmcgdXBrZWVwCgoqKlBsYXllciBJRCBXYXRjaGxpc3QqKgpUaGUgRlBMIGZlZWQgb2NjYXNpb25hbGx5IHJlYXNzaWducyBhIHBsYXllcidzIElEIG51bWJlciB0byBhIGNvbXBsZXRlbHkgZGlmZmVyZW50IHBsYXllciAodXN1YWxseSB3aGVuIHNvbWVvbmUgbGVhdmVzIHRoZSBsZWFndWUgYW5kIGEgbmV3IHBsYXllciAiaW5oZXJpdHMiIHRoZSBvbGQgc2xvdCkuIFRoaXMgY2F0Y2hlcyB0aGF0IGF1dG9tYXRpY2FsbHkgYW5kIGxvZ3MgaXQgaGVyZSwgc28gaXQgY2FuJ3Qgc2lsZW50bHkgbWVzcyB1cCBhIHRvdXJuYW1lbnQgd2l0aG91dCB5b3Uga25vd2luZy4KCioqUGxheWVyIFBob3RvIFZlcmlmaWNhdGlvbioqCkNoZWNrcyB0aGF0IGV2ZXJ5IHBsYXllcidzIHBob3RvIGFjdHVhbGx5IGxvYWRzIHByb3Blcmx5IGZyb20gRlBMJ3Mgc3lzdGVtLiBBbnlvbmUgd2hvc2UgcGhvdG8gaXMgYnJva2VuIGdldHMgYXV0b21hdGljYWxseSBleGNsdWRlZCBmcm9tIFN0b2NrIE1hcmtldCdzIGRyYWZ0IHBhY2tzLCBzbyB1c2VycyBuZXZlciBkcmFmdCBhIHBsYXllciB3aXRoIG5vIHBob3RvLgoKKipVcGxvYWQgUGxheWVyIFBob3RvKioKVGhlIGZpeCBmb3IgdGhlIGFib3ZlIOKAlCBwaWNrIGEgcGxheWVyIHdpdGggYSBtaXNzaW5nIHBob3RvLCBzZWFyY2ggR29vZ2xlIEltYWdlcyBmb3IgdGhlbSwgZG93bmxvYWQgb25lIHlvdSBsaWtlLCBhbmQgdXBsb2FkIGl0IGRpcmVjdGx5LiBHb2VzIGxpdmUgaW1tZWRpYXRlbHkuCgotLS0KCiMjIDUuIENvbW11bmljYXRpb25zICYgRmluYW5jZQoKKipNZXNzYWdlIENlbnRlcioqCkJyb2FkY2FzdCBhIG1lc3NhZ2UgdG8gZXZlcnkgdXNlciDigJQgc2hvd3MgdXAgaW4gdGhlaXIgbm90aWZpY2F0aW9uIGJlbGwgdW50aWwgeW91IHR1cm4gaXQgb2ZmLiBVc2UgdGhpcyBmb3IgYW5ub3VuY2VtZW50cyBsaWtlICJHYW1ld2VlayAxMiBwcmVkaWN0aW9ucyBjbG9zZSBTYXR1cmRheS4iCgoqKlBheW1lbnRzICYgQm9va2tlZXBpbmcqKgpBIGxlZGdlciwgbm90IGEgcmVhbCBwYXltZW50IHByb2Nlc3NvciDigJQgdGhlIGFwcCBuZXZlciBhY3R1YWxseSB0YWtlcyBhbnlvbmUncyBtb25leSBhdXRvbWF0aWNhbGx5LiBUaGlzIHNob3dzIHdoYXQgZWFjaCB1c2VyIG93ZXMgKGVudHJ5IGZlZXMgdGhleSd2ZSByYWNrZWQgdXAgYnkgam9pbmluZyB0b3VybmFtZW50cykgc28geW91IGNhbiB0aWNrIHRoZW0gb2ZmIG9uY2UgeW91J3ZlIGFjdHVhbGx5IGJlZW4gcGFpZCAoY2FzaCwgYmFuayB0cmFuc2Zlciwgd2hhdGV2ZXIpIGluIHJlYWwgbGlmZS4KCi0tLQoKIyMgNi4gTW9uaXRvcmluZwoKKipBY3Rpdml0eSBMb2cqKgpTaG93cyBldmVyeXRoaW5nIHlvdSd2ZSBjbGlja2VkL2RvbmUgb24gdGhpcyBhZG1pbiBwYWdlIGR1cmluZyB5b3VyIGN1cnJlbnQgc2Vzc2lvbi4gVXNlZnVsIGZvciBkb3VibGUtY2hlY2tpbmcgd2hhdCB5b3UganVzdCBkaWQsIG9yIHNwb3R0aW5nIGFuIGVycm9yIG1lc3NhZ2UgeW91IG1pZ2h0J3ZlIG1pc3NlZC4KCi0tLQoKIyMgVEVTVElORyBUT09MUyDigJQgc2VwYXJhdGUgc2VjdGlvbiwgbXVzdCBiZSByZW1vdmVkIGJlZm9yZSByZWFsIHVzZXJzIGFyZSBvbiB0aGUgcGxhdGZvcm0KClRoZXNlIGFsbCBmYWJyaWNhdGUgZmFrZSBkYXRhIG9yIGJ5cGFzcyByZWFsIHJlc3VsdHMuIEdlbnVpbmVseSB1c2VmdWwgcmlnaHQgbm93IHdoaWxlIHRlc3RpbmcsIGJ1dCBldmVyeSBvbmUgb2YgdGhlbSBuZWVkcyB0byBnbyBiZWZvcmUgZ28tbGl2ZSDigJQgKip3aXRoIG9uZSBleGNlcHRpb24qKjoKCi0gKipGdWxsIFBsYXRmb3JtIFJlc2V0Kiog4oCUIHRoZSBvbmUgdG9vbCBpbiB0aGlzIHNlY3Rpb24gdG8gYWN0dWFsbHkgKmtlZXAqLiBJdCB3aXBlcyBldmVyeSB0b3VybmFtZW50LCBlbnRyeSwgd2FsbGV0IHRyYW5zYWN0aW9uLCBtYXRjaCByZXN1bHQsIGFuZCBwbGF5ZXIgc3RhdCBhY3Jvc3MgdGhlIHdob2xlIHBsYXRmb3JtIGluIG9uZSBjbGljaywgd2l0aCBhIHR5cGVkIGNvbmZpcm1hdGlvbiByZXF1aXJlZC4gVGhpcyBpcyBnZW51aW5lbHkgdGhlIGNvcnJlY3QgU3RlcCAwIHRvb2wgZm9yIGEgcmVhbCBwcmUtbGF1bmNoIGNsZWFuIHNsYXRlIHRvbywgbm90IGp1c3QgZm9yIHRlc3Rpbmcg4oCUIGxlYXZlIHRoaXMgb25lIGluIHBsYWNlLgotICoqU2VlZCBTZWFzb24gRGF0YSoqIOKAlCBpbnZlbnRzIHJlYWxpc3RpYy1sb29raW5nIGZha2UgZml4dHVyZXMgYW5kIHJlc3VsdHMgZm9yIGEgcmFuZ2Ugb2YgZ2FtZXdlZWtzLCBzbyB5b3UgaGF2ZSBzb21ldGhpbmcgdG8gdGVzdCBhZ2FpbnN0LgotICoqU2VlZCBUZXN0IFVzZXJzICYgRW50cmllcyoqIOKAlCBjcmVhdGVzIDMwIGZha2UgYWNjb3VudHMgYW5kIGVudGVycyB0aGVtIGludG8gd2hhdGV2ZXIgdG91cm5hbWVudHMgYXJlIGN1cnJlbnRseSBsaXZlLCB3aXRoIHJhbmRvbSBwcmVkaWN0aW9ucy9waWNrcy9zcXVhZHMsIHNvIGEgdG91cm5hbWVudCBpc24ndCBlbXB0eSBkdXJpbmcgdGVzdGluZy4KLSAqKk1hcmsgR2FtZXMgRmluaXNoZWQqKiDigJQgbGV0cyB5b3UgZmxpcCBhIG1hdGNoIHRvICJmaW5pc2hlZCIgb24gZGVtYW5kICh1c2luZyB3aGF0ZXZlciBmYWtlIGRhdGEgd2FzIHNlZWRlZCkgaW5zdGVhZCBvZiB3YWl0aW5nIGZvciBhIHJlYWwgbWF0Y2ggdG8gYWN0dWFsbHkgaGFwcGVuLCBzbyB5b3UgY2FuIHRlc3QgdGhlIHNldHRsZW1lbnQgbG9naWMgd2l0aG91dCB3YWl0aW5nIGZvciByZWFsIGZvb3RiYWxsLgotICoqR2VuZXJhdGUgVGVzdCBHYW1ld2VlayBEYXRhKiog4oCUIGEgb25lLWNsaWNrIHZlcnNpb24gdGhhdCBmYWJyaWNhdGVzIGEgZnVsbCBnYW1ld2VlaydzIHdvcnRoIG9mIHJlc3VsdHMgYW5kIHN0YXRzIGluIG9uZSBnby4KLSAqKlN0b2NrIE1hcmtldCDigJQgRnVsbCBUZXN0IFJlc2V0Kiog4oCUIHdpcGVzIGV2ZXJ5IFN0b2NrIE1hcmtldCB0YWJsZSBhbmQgc3RhcnRzIGNvbXBsZXRlbHkgZnJlc2ggYXQgR2FtZXdlZWsgMSwgZm9yIHJlcGVhdGVkIHRlc3RpbmcgY3ljbGVzLgo=';
        const guideBuffer = Buffer.from(guideBase64, 'base64');

        const { error: guideUploadError } = await masterDb.storage
          .from('admin-docs')
          .upload('ADMIN-PANEL-GUIDE.md', guideBuffer, { contentType: 'text/markdown', upsert: true });
        if (guideUploadError) {
          return res.status(500).json({ error: 'Upload failed', detail: guideUploadError.message });
        }

        const { data: guideUrlData } = masterDb.storage.from('admin-docs').getPublicUrl('ADMIN-PANEL-GUIDE.md');
        return res.status(200).json({ success: true, url: guideUrlData.publicUrl });
      }

      if (action === 'admin_wipe_tournament_schema') {
        const { data: wipeCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!wipeCaller || !wipeCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const tType = req.body.tournament_type;
        const tables = TOURNAMENT_SCHEMA_TABLES[tType];
        if (!tables) return res.status(400).json({ error: `Unknown tournament_type — must be one of: ${Object.keys(TOURNAMENT_SCHEMA_TABLES).join(', ')}` });

        try {
          const deletedCounts = {};
          for (const table of tables) {
            const pkColumn = TOURNAMENT_TABLE_PK_OVERRIDES[`${tType}.${table}`] || 'id';
            const { error: delErr, count } = await supabaseAdmin
              .schema(tType).from(table).delete({ count: 'exact' }).not(pkColumn, 'is', null);
            if (delErr) {
              console.error(`admin_wipe_tournament_schema: failed to clear ${tType}.${table}:`, delErr.message);
              deletedCounts[table] = `error: ${delErr.message}`;
            } else {
              deletedCounts[table] = count ?? 0;
            }
          }
          return res.status(200).json({ success: true, tournament_type: tType, deleted: deletedCounts });
        } catch (err) {
          console.error('admin_wipe_tournament_schema error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Resets matches in a gameweek range back to blank/upcoming and
      // deletes their player_gameweek_stats — a clean slate for
      // re-testing, since matches finished during earlier test runs
      // (before the seed tool existed, or before the settlement bug was
      // fixed) would otherwise sit there with stale results and mess up
      // a fresh test. Scoped to an explicit GW range on purpose — no
      // "clear everything" option, so this can never touch a gameweek
      // outside the range typed in. Requires typing CLEAR to confirm,
      // since this deletes real rows.
      if (action === 'clear_gameweek_range') {
        const { data: clearCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!clearCaller || !clearCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const clearFromGw = parseInt(req.body.from_gw);
        const clearToGw = parseInt(req.body.to_gw);
        const confirmPhrase = req.body.confirm;
        if (!clearFromGw || !clearToGw || clearFromGw < 1 || clearToGw > 38 || clearToGw < clearFromGw) {
          return res.status(400).json({ error: 'from_gw and to_gw (1-38, from_gw <= to_gw) are required' });
        }
        if (confirmPhrase !== 'CLEAR') {
          return res.status(400).json({ error: 'Confirmation phrase did not match' });
        }

        try {
          const { error: matchClearErr, count: matchCount } = await masterDb
            .from('matches')
            .update({ status: 'upcoming', home_score: null, away_score: null, result: null }, { count: 'exact' })
            .gte('gameweek', clearFromGw).lte('gameweek', clearToGw);
          if (matchClearErr) return res.status(500).json({ error: matchClearErr.message });

          const { error: statsClearErr, count: statsCount } = await masterDb
            .from('player_gameweek_stats')
            .delete({ count: 'exact' })
            .gte('gameweek', clearFromGw).lte('gameweek', clearToGw);
          if (statsClearErr) return res.status(500).json({ error: statsClearErr.message });

          return res.status(200).json({
            success: true, from_gw: clearFromGw, to_gw: clearToGw,
            matches_reset: matchCount ?? null, stat_rows_deleted: statsCount ?? null
          });
        } catch (err) {
          console.error('clear_gameweek_range error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // The checkbox tool — mark specific matches finished using
      // whatever result/stats data is ALREADY sitting in the database
      // (e.g. inserted directly via SQL), rather than generating
      // anything. This is deliberately separate from
      // generate_test_gameweek_data, which fabricates its own data —
      // this one trusts what's already there and just flips status,
      // then fires the same real trigger functions production uses.
      if (action === 'mark_matches_finished') {
        const { data: markCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!markCaller || !markCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { match_ids: matchIds } = req.body;
        if (!Array.isArray(matchIds) || matchIds.length === 0) {
          return res.status(400).json({ error: 'match_ids (array) is required' });
        }
        console.log(`[MARK_MATCHES_FINISHED] Starting — match_ids: ${JSON.stringify(matchIds)}`);

        try {
          const { data: matchesToMark, error: fetchErr } = await masterDb
            .from('matches').select('id, gameweek, home_score, away_score').in('id', matchIds);
          if (fetchErr) return res.status(500).json({ error: fetchErr.message });

          // A match with no real score yet must never be flipped to
          // 'finished' — comparing null > null silently falls through to
          // "draw" everywhere downstream (LMS elimination, Predictions
          // result scoring), producing a confident-looking wrong answer
          // instead of an error. Confirmed as a real, non-hypothetical
          // bug this session: 4 real LMS eliminations and 12 real
          // Predictions scores were computed from a null-derived fake
          // draw before Seed Season Data had ever been run for that
          // gameweek — they only happened to be correct because the real
          // regenerated result also turned out to be a genuine draw.
          const readyToMark = [];
          const skippedNoScore = [];
          for (const m of (matchesToMark || [])) {
            if (m.home_score === null || m.away_score === null) {
              skippedNoScore.push(m.id);
            } else {
              readyToMark.push(m);
            }
          }
          if (skippedNoScore.length > 0) {
            console.warn(`[MARK_MATCHES_FINISHED] Skipping match_ids with no real score yet (run Seed Season Data first): ${JSON.stringify(skippedNoScore)}`);
          }

          const gameweeksTouched = new Set();
          for (const m of readyToMark) {
            const hs = m.home_score;
            const as = m.away_score;
            const result = hs > as ? 'H' : as > hs ? 'A' : 'D';
            await masterDb.from('matches').update({ status: 'finished', result }).eq('id', m.id);
            gameweeksTouched.add(m.gameweek);
          }

          // Same real function live-scores.js uses for real.
          let predictionsScored = false;
          try {
            console.log(`[PREDICTIONS_DEBUG] mark_matches_finished: requiring live-scores.js, gameweeksTouched=${JSON.stringify([...gameweeksTouched])}`);
            const { calculatePointsForGameweek } = require('./live-scores.js');
            console.log(`[PREDICTIONS_DEBUG] mark_matches_finished: require succeeded, calculatePointsForGameweek is ${typeof calculatePointsForGameweek}`);
            for (const gw of gameweeksTouched) {
              await calculatePointsForGameweek(supabaseAdmin, masterDb, gw);
              await checkAndFinishSeasonTournament(supabaseAdmin, masterDb, 'predictions', gw);
            }
            predictionsScored = true;
            console.log(`[PREDICTIONS_DEBUG] mark_matches_finished: all gameweeks processed successfully`);
          } catch (predErr) {
            console.error('[PREDICTIONS_DEBUG] mark_matches_finished: Predictions scoring failed (non-fatal):', predErr, predErr?.stack);
          }

          // Fantasy and LMS both update live per-match, same as
          // Predictions — a player's points, or whether their LMS pick
          // survived, are knowable the moment the relevant match finishes,
          // not just once the whole gameweek is done. Stock Market/LMS's
          // round-completion (settlement, winner declaration) still waits
          // for the full gameweek below, since those genuinely can't be
          // decided safely early.
          const fantasyResults = {};
          const lmsResults = {};
          for (const gw of gameweeksTouched) {
            fantasyResults[gw] = await updateFantasyPointsForGameweek(masterDb, gw);
            console.log(`[MARK_MATCHES_FINISHED] GW${gw} Fantasy: ${fantasyResults[gw].fantasy_players_updated} players updated`);

            const { data: liveLmsTournaments, error: lmsFetchErr } = await supabaseAdmin
              .schema('lms').from('tournaments').select('id').eq('status', 'live');
            console.log(`[MARK_MATCHES_FINISHED] GW${gw} LMS: found ${(liveLmsTournaments || []).length} live tournament(s), fetch error: ${lmsFetchErr ? lmsFetchErr.message : 'none'}`);
            let newlyEliminated = 0;
            for (const t of (liveLmsTournaments || [])) {
              // Real fix: this used to call straight through with no
              // deadline check at all, unlike every other call site of
              // this function - confirmed live as the cause of genuine,
              // still-active players being marked as having missed a
              // gameweek whose real first kickoff hadn't happened yet.
              const { data: gwMatchesForDeadline } = await masterDb
                .from('matches').select('status, kickoff_time').eq('gameweek', gw);
              const anyStarted = (gwMatchesForDeadline || []).some(m => m.status === 'live' || m.status === 'finished');
              const earliestKickoff = (gwMatchesForDeadline || []).reduce((min, m) => {
                const t2 = new Date(m.kickoff_time).getTime();
                return (min === null || t2 < min) ? t2 : min;
              }, null);
              const deadlineGenuinelyPassed = anyStarted || (earliestKickoff !== null && Date.now() >= earliestKickoff);
              if (!deadlineGenuinelyPassed) {
                console.log(`[MARK_MATCHES_FINISHED] GW${gw} LMS tournament ${t.id}: skipped - real deadline hasn't passed yet.`);
                continue;
              }
              const r = await updateLmsPicksForGameweek(masterDb, supabaseAdmin, t.id, gw);
              console.log(`[MARK_MATCHES_FINISHED] GW${gw} LMS tournament ${t.id}: ${r.newly_eliminated} newly eliminated`);
              newlyEliminated += r.newly_eliminated;
            }
            lmsResults[gw] = { newly_eliminated: newlyEliminated };
          }

          const gameweekResults = {};
          for (const gw of gameweeksTouched) {
            gameweekResults[gw] = await finalizeGameweekIfComplete(masterDb, supabaseAdmin, gw);
            gameweekResults[gw].fantasy_players_updated = fantasyResults[gw]?.fantasy_players_updated || 0;
            gameweekResults[gw].lms_newly_eliminated = lmsResults[gw]?.newly_eliminated || 0;
          }

          return res.status(200).json({
            success: true, matches_marked: readyToMark.length,
            skipped_no_score: skippedNoScore.length > 0 ? skippedNoScore : undefined,
            skipped_reason: skippedNoScore.length > 0 ? 'These matches have no real score yet — run Seed Season Data for this gameweek first, then mark them finished.' : undefined,
            predictions_scored: predictionsScored, gameweek_results: gameweekResults
          });
        } catch (err) {
          console.error('mark_matches_finished error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Simulate ONE match finishing — same generation logic as the bulk
      // tool above (literally the same function), same points-calculation
      // call, just scoped to a single match instead of a whole gameweek.
      // This is what lets a gameweek be tested match-by-match, the way a
      // real Saturday 3pm slate actually plays out, instead of everything
      // resolving at once.
      if (action === 'simulate_match_finish') {
        const { data: simCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!simCaller || !simCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { match_id: simMatchId } = req.body;
        if (!simMatchId) return res.status(400).json({ error: 'match_id is required' });

        try {
          const { data: match, error: matchErr } = await masterDb
            .from('matches').select('id, gameweek, home_team, away_team').eq('id', simMatchId).maybeSingle();
          if (matchErr || !match) return res.status(404).json({ error: 'Match not found' });

          const { data: teams } = await masterDb.from('teams').select('id, name');
          const teamIdByName = {};
          (teams || []).forEach(t => { teamIdByName[t.name] = t.id; });

          const { data: allPlayers } = await masterDb
            .from('players').select('id, web_name, team, element_type, photo, custom_photo_url');
          const playersByTeamId = {};
          (allPlayers || []).forEach(p => {
            if (!playersByTeamId[p.team]) playersByTeamId[p.team] = [];
            playersByTeamId[p.team].push(p);
          });

          const statByPlayerId = {};
          const matchUpdate = simulateOneMatchIntoAccumulator(match, match.gameweek, teamIdByName, playersByTeamId, statByPlayerId);

          const { error: matchUpdateErr } = await masterDb.from('matches').update({
            home_score: matchUpdate.home_score, away_score: matchUpdate.away_score,
            status: matchUpdate.status, result: matchUpdate.result
          }).eq('id', matchUpdate.id);
          if (matchUpdateErr) return res.status(500).json({ error: matchUpdateErr.message });

          const statRows = Object.values(statByPlayerId);
          if (statRows.length > 0) {
            await masterDb.from('player_gameweek_stats').upsert(statRows, { onConflict: 'gameweek,player_id' });
          }

          // Same real function live-scores.js will use for real — not a
          // reimplementation. Safe to call after every single match too;
          // it only scores predictions for matches that are actually
          // finished, and it's idempotent (upsert-based).
          let predictionsScored = false;
          try {
            const { calculatePointsForGameweek } = require('./live-scores.js');
            await calculatePointsForGameweek(supabaseAdmin, masterDb, match.gameweek);
            await checkAndFinishSeasonTournament(supabaseAdmin, masterDb, 'predictions', match.gameweek);
            predictionsScored = true;
          } catch (predErr) {
            console.error('simulate_match_finish: Predictions scoring step failed (non-fatal):', predErr);
          }

          const fantasyResult = await updateFantasyPointsForGameweek(masterDb, match.gameweek);
          // Deliberately NOT calling checkAndFinishSeasonTournament here —
          // this only updates players.event_points, not
          // tournament_entries.entry_points (that happens separately in
          // settleFantasyGameweekScores, via finalizeGameweekIfComplete).
          // Calling the finish-check here read stale entry_points and
          // could mark the tournament finished with prize_awarded never
          // set for anyone — confirmed as a real bug, not a one-off.

          return res.status(200).json({
            success: true, match_id: matchUpdate.id, gameweek: match.gameweek,
            home_team: match.home_team, away_team: match.away_team,
            home_score: matchUpdate.home_score, away_score: matchUpdate.away_score,
            players_with_stats: statRows.length, predictions_scored: predictionsScored,
            fantasy_players_updated: fantasyResult.fantasy_players_updated
          });
        } catch (err) {
          console.error('simulate_match_finish error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Simulate ONE match going live (in progress) — no player stats or
      // points yet, matching real behaviour: a live match doesn't award
      // points until it's actually finished. This is purely so the "In
      // Play" live-score UI can be tested before committing to a result.
      if (action === 'simulate_match_live') {
        const { data: liveCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!liveCaller || !liveCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { match_id: liveMatchId, home_score: liveHomeScore, away_score: liveAwayScore } = req.body;
        if (!liveMatchId) return res.status(400).json({ error: 'match_id is required' });

        try {
          const { error: liveUpdateErr } = await masterDb.from('matches').update({
            status: 'live',
            home_score: Number.isInteger(liveHomeScore) ? liveHomeScore : 0,
            away_score: Number.isInteger(liveAwayScore) ? liveAwayScore : 0
          }).eq('id', liveMatchId);
          if (liveUpdateErr) return res.status(500).json({ error: liveUpdateErr.message });

          return res.status(200).json({ success: true });
        } catch (err) {
          console.error('simulate_match_live error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Toggle the testing pause switch — while paused, live-scores.js,
      // sync-players.js, and sync-fixtures.js all skip real FPL calls
      // entirely (checked at the very top of each), so admin-simulated
      // test data for the current gameweek can't be silently overwritten.
      if (action === 'admin_set_polling_paused') {
        const { data: pauseCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!pauseCaller || !pauseCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { paused } = req.body;
        try {
          await masterDb.from('master_clock').update({ polling_paused: !!paused }).eq('id', 'current');
          return res.status(200).json({ success: true, polling_paused: !!paused });
        } catch (err) {
          console.error('admin_set_polling_paused error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // ADMIN: force a re-sync next time this gameweek is processed, by
      // clearing its cached row(s). Useful if FPL corrects a result after
      // the fact. Omit gameweek to clear the whole cache.
      if (action === 'clear_gameweek_stats_cache') {
        const { data: caller, error: callerError } = await supabaseAdmin
          .from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (callerError || !caller || !caller.is_admin) {
          return res.status(403).json({ error: 'Admin access required' });
        }

        try {
          let query = masterDb.from('player_gameweek_stats').delete();
          query = req.body.gameweek ? query.eq('gameweek', req.body.gameweek) : query.gte('gameweek', 0);
          await query;
          return res.status(200).json({ success: true });
        } catch (err) {
          console.error('clear_gameweek_stats_cache error:', err);
          return res.status(500).json({ error: err.message });
        }
      }


      // JOIN tournament (user action) — also used to save/update a Fantasy
      // Manager squad, since a squad is just extra payload on the entry.
      // ADMIN: instantly seed valid random squads for a list of existing
      // users, skipping the draft UI entirely — for repeated testing
      // without having to click through drafting every single time.
      // TEMPORARY TEST TOOL — delete after testing. Force-closes the
      // draft window right now instead of needing manual SQL each time.
      // TEMPORARY TEST TOOL — delete after testing. Advances the master
      // clock's current gameweek by 1. Used to just bump the clock,
      // relying on real historical FPL data already being finished for
      // that gameweek — but with the season freshly reset to 0, there's
      // no real data to rely on any more. Now it generates a full test
      // result for the gameweek being left (same generator function used
      // everywhere else, so it's the same real mechanics, not new logic)
      // before advancing, so Stock Market always has something to settle.
      // Real, genuine admin action - lets an admin directly set a new
      // password for any user by email, no reset-link flow needed.
      // Ported from an earlier project's real mechanism (Supabase's
      // native admin API genuinely supports this), but fixed here to
      // actually verify is_admin - the original sent a PIN the backend
      // never checked at all, meaning anyone could reset anyone's
      // password there. This uses the same, proven admin check already
      // used correctly elsewhere on this site.
      if (action === 'admin_set_password') {
        const { data: setPwCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!setPwCaller || !setPwCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { email: targetEmail, new_password } = req.body;
        if (!targetEmail || !new_password) {
          return res.status(400).json({ error: 'email and new_password are required' });
        }
        if (new_password.length < 6) {
          return res.status(400).json({ error: 'Password must be at least 6 characters' });
        }

        // Real fix, confirmed live: listUsers() only returns one page
        // (50 by default), but this project genuinely has more accounts
        // than that - confirmed a real user existed but was silently
        // never checked, simply because they weren't in the first page.
        // Paginates through every page until found or genuinely exhausted.
        let targetUser = null;
        let page = 1;
        let pagesChecked = 0;
        while (!targetUser) {
          const { data: usersPage, error: listError } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 200 });
          if (listError) return res.status(500).json({ error: listError.message });
          pagesChecked++;
          targetUser = usersPage.users.find(u => u.email && u.email.toLowerCase() === targetEmail.toLowerCase());
          if (targetUser) break;
          if (usersPage.users.length === 0) break; // genuinely no more pages
          page++;
          if (pagesChecked > 20) break; // safety cap - 4000 users, genuinely shouldn't be reachable here
        }
        if (!targetUser) {
          return res.status(404).json({
            error: 'No user found with that email',
            debug: { pages_checked: pagesChecked }
          });
        }

        const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(targetUser.id, {
          password: new_password
        });
        if (updateError) return res.status(500).json({ error: updateError.message });

        return res.status(200).json({ success: true, message: `Password updated for ${targetEmail}` });
      }

      if (action === 'stockmarket_advance_gameweek') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        try {
          const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
          const leavingGw = clock ? clock.current_gameweek : 0;
          const newGw = leavingGw + 1;

          let testDataGenerated = false;
          let stockMarketSettled = 0;
          let lmsSettled = 0;
          let fantasyUpdated = 0;

          if (leavingGw > 0) {
            // Check BEFORE generating anything — if the leaving gameweek
            // was already finished (e.g. via Mark Games Finished), it
            // already has real results everything downstream has been
            // scored/settled against. Regenerating here would silently
            // overwrite those with brand new random results, corrupting
            // Predictions/Stock Market/LMS without any of them knowing
            // the ground truth had changed under them. Only auto-generate
            // as a safety net when the admin genuinely never finished it.
            const { data: gwMatchesBefore } = await masterDb
              .from('matches')
              .select('status')
              .eq('gameweek', leavingGw);
            const alreadyFinished = gwMatchesBefore && gwMatchesBefore.length > 0
              && gwMatchesBefore.every(m => m.status === 'finished');

            if (!alreadyFinished) {
              // generateTestGameweekData itself refuses to fabricate
              // results while real polling is active — this just
              // surfaces that as a clear error instead of silently
              // treating it as "nothing generated".
              const genResult = await generateTestGameweekData(masterDb, leavingGw, supabaseAdmin);
              if (genResult.status !== 200) {
                return res.status(genResult.status).json(genResult.body);
              }
              testDataGenerated = true;
            }

            // Fantasy updates live per-match/whenever called, not gated
            // on the whole gameweek — same as mark_matches_finished.
            const fantasyResult = await updateFantasyPointsForGameweek(masterDb, leavingGw);
            fantasyUpdated = fantasyResult.fantasy_players_updated;

            // Settlement only ever checks "is the CURRENT clock gameweek's
            // matches all finished" — and this action is about to move the
            // clock away from leavingGw forever. Without explicitly
            // settling it here first, no page load would ever check back
            // on it again, and it would just silently never settle. Same
            // real functions production uses, just called directly instead
            // of waiting for a page load to trigger them.
            const { data: gwMatches } = await masterDb
              .from('matches')
              .select('home_team, away_team, home_score, away_score, status, kickoff_time')
              .eq('gameweek', leavingGw);
            const allFinished = gwMatches && gwMatches.length > 0 && gwMatches.every(m => m.status === 'finished');

            if (allFinished) {
              // Fantasy's "Best Single Gameweek" / "Longest Scoring Streak"
              // records depend on this snapshot existing for every finished
              // gameweek. It used to only fire if someone happened to load
              // Fantasy Manager's page (or save a squad) in the narrow
              // window between a gameweek finishing and it being advanced —
              // easy to miss entirely, which is exactly why those records
              // were showing "no data yet". Guaranteed here instead.
              await snapshotGameweekIfNeeded(masterDb, leavingGw);

              // Locks in each Fantasy entry's real score for this gameweek
              // (their squad exactly as it stood) into a genuine
              // accumulating total, before event_points gets reset below
              // for the next gameweek. Fixes rank/points being retroactively
              // exploitable via a transfer.
              await settleFantasyGameweekScores(masterDb, supabaseAdmin, leavingGw);
              await checkAndFinishSeasonTournament(supabaseAdmin, masterDb, 'fantasy', leavingGw);

              const { data: liveStockMarkets } = await supabaseAdmin
                .schema('stockmarket').from('tournaments').select('id').eq('status', 'live');
              for (const t of (liveStockMarkets || [])) {
                await ensureMatchupsForGameweek(supabaseAdmin, t.id, leavingGw);
                // Settlement must run BEFORE relegation, not after — a
                // real bug, confirmed live: relegation was ranking people
                // using their value from BEFORE this gameweek's real
                // matches were even credited, then excluding anyone cut
                // from ever having that same gameweek's real performance
                // calculated at all. Exactly like relegating a team
                // before their final match is played. Now everyone gets
                // genuine credit for the gameweek they just played,
                // THEN the bottom N get cut using their true, final value.
                await processHeadToHeadGameweek(supabaseAdmin, masterDb, t.id, leavingGw);
                await applyDueStages(supabaseAdmin, t.id, leavingGw);
                await checkAndFinishStockMarketTournament(supabaseAdmin, t.id, leavingGw);
                await forceSellDepartedPlayers(supabaseAdmin, masterDb, t.id, leavingGw);
                await unlockMidweekReplacements(supabaseAdmin, t.id, leavingGw);
                stockMarketSettled++;
              }

              const { data: liveLms } = await supabaseAdmin
                .schema('lms').from('tournaments').select('id').eq('status', 'live');
              for (const t of (liveLms || [])) {
                await updateLmsPicksForGameweek(masterDb, supabaseAdmin, t.id, leavingGw);
                await finalizeLmsRoundIfComplete(supabaseAdmin, t.id, leavingGw);
                lmsSettled++;
              }
            }
          }

          // event_points represents only the CURRENT gameweek's contribution
          // (total_points is the season-cumulative one) — it was never
          // being reset when the clock moved to a new gameweek, so it just
          // sat at whatever the leaving gameweek's final values were until
          // individual players' new stats happened to overwrite them.
          // Confirmed as a real bug: swapping in a player who scored well
          // last gameweek inflated "This Gameweek" before anything in the
          // new gameweek had actually happened.
          await masterDb.from('players').update({ event_points: 0 }).neq('id', -1);

          // Real, serious bug fixed here: this auto-pause was originally
          // written for an isolated test scenario, but this function
          // later became the ONE, real gameweek-advancement mechanism
          // used for genuine live tournaments too (per the frontend's own
          // comment explaining that consolidation) - without ever
          // removing this side effect. Confirmed as the actual cause of a
          // real, 4-day-long outage: every live sync (fixtures, scores)
          // silently stopped the moment gameweek 1 genuinely advanced to
          // 2, with no automatic resume, affecting every tournament type
          // site-wide. Pausing polling should never be part of a genuine,
          // live gameweek transition - removed entirely.
          await masterDb.from('master_clock').update({ current_gameweek: newGw }).eq('id', 'current');
          return res.status(200).json({
            success: true, new_gameweek: newGw, test_data_generated: testDataGenerated,
            stock_market_tournaments_settled: stockMarketSettled,
            lms_tournaments_settled: lmsSettled,
            fantasy_players_updated: fantasyUpdated
          });
        } catch (err) {
          console.error('stockmarket_advance_gameweek error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Admin saves the relegation-stage schedule for a tournament — up to
      // 8 stages, each independently editable (trigger gameweek, how many
      // get cut, and the cost-per-action multiplier from that point on).
      // A stage already applied is left untouched even if included in the
      // payload — its effect already happened and can't be un-done by
      // editing the row after the fact.
      if (action === 'stockmarket_save_stages') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id: stagesTournamentId, stages } = req.body;
        if (!stagesTournamentId || !Array.isArray(stages)) {
          return res.status(400).json({ error: 'tournament_id and a stages array are required' });
        }

        try {
          const { data: existingStages } = await supabaseAdmin
            .schema('stockmarket').from('tournament_stages')
            .select('stage_number, applied').eq('tournament_id', stagesTournamentId);
          const appliedNumbers = new Set((existingStages || []).filter(s => s.applied).map(s => s.stage_number));

          const results = [];
          for (const s of stages) {
            const stageNumber = parseInt(s.stage_number);
            if (!stageNumber || stageNumber < 1 || stageNumber > 8) continue;
            if (appliedNumbers.has(stageNumber)) {
              results.push({ stage_number: stageNumber, skipped: true, reason: 'already applied' });
              continue;
            }
            const triggerGw = s.trigger_gameweek === '' || s.trigger_gameweek == null ? null : parseInt(s.trigger_gameweek);
            const relegateCount = Math.max(0, parseInt(s.relegate_count) || 0);
            const costMultiplier = Math.max(0.01, parseFloat(s.cost_multiplier) || 1);

            if (triggerGw == null) {
              // Blank trigger week = this slot isn't in use; remove any
              // existing unapplied row for it rather than leaving a stale one.
              await supabaseAdmin.schema('stockmarket').from('tournament_stages')
                .delete().eq('tournament_id', stagesTournamentId).eq('stage_number', stageNumber).eq('applied', false);
              results.push({ stage_number: stageNumber, cleared: true });
              continue;
            }

            await supabaseAdmin.schema('stockmarket').from('tournament_stages')
              .upsert({
                tournament_id: stagesTournamentId, stage_number: stageNumber,
                trigger_gameweek: triggerGw, relegate_count: relegateCount, cost_multiplier: costMultiplier,
                applied: false
              }, { onConflict: 'tournament_id,stage_number' });
            results.push({ stage_number: stageNumber, saved: true, trigger_gameweek: triggerGw, relegate_count: relegateCount, cost_multiplier: costMultiplier });
          }

          return res.status(200).json({ success: true, results });
        } catch (err) {
          console.error('stockmarket_save_stages error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Admin: change how long a tournament runs after it's already live —
      // e.g. shortening or extending it. Only blocked once the tournament
      // has actually finished, since that point is meant to be permanent.
      if (action === 'stockmarket_edit_end_gameweek') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id: editTournamentId, end_gameweek: newEndGameweek } = req.body;
        if (!editTournamentId || !newEndGameweek) {
          return res.status(400).json({ error: 'tournament_id and end_gameweek are required' });
        }

        const { data: editTourn } = await supabaseAdmin
          .schema('stockmarket').from('tournaments')
          .select('status').eq('id', editTournamentId).maybeSingle();
        if (!editTourn) return res.status(404).json({ error: 'Tournament not found' });
        if (editTourn.status === 'finished') {
          return res.status(400).json({ error: 'Tournament has already finished — end_gameweek is locked' });
        }

        const { error: editError } = await supabaseAdmin
          .schema('stockmarket').from('tournaments')
          .update({ end_gameweek: parseInt(newEndGameweek) })
          .eq('id', editTournamentId);
        if (editError) return res.status(500).json({ error: editError.message });

        return res.status(200).json({ success: true, end_gameweek: parseInt(newEndGameweek) });
      }

      // One-click version of the manual SQL reset used for testing —
      // wipes every Stock Market table clean, creates one fresh
      // 'upcoming' tournament at gameweek 1, and resets the shared
      // master clock. Admin only, and deliberately mirrors the existing
      // reset SQL exactly rather than trying to be clever about scoping,
      // since that SQL has been the trusted, hand-verified process all
      // along.
      if (action === 'stockmarket_full_reset') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        try {
          await supabaseAdmin.schema('stockmarket').from('matchups').delete().neq('id', '00000000-0000-0000-0000-000000000000');
          await supabaseAdmin.schema('stockmarket').from('player_gw_history').delete().neq('id', '00000000-0000-0000-0000-000000000000');
          await supabaseAdmin.schema('stockmarket').from('transactions').delete().neq('id', '00000000-0000-0000-0000-000000000000');
          await supabaseAdmin.schema('stockmarket').from('audit_log').delete().neq('id', '00000000-0000-0000-0000-000000000000');
          await supabaseAdmin.schema('stockmarket').from('player_market').delete().neq('id', '00000000-0000-0000-0000-000000000000');
          await supabaseAdmin.schema('stockmarket').from('tournament_entries').delete().neq('id', '00000000-0000-0000-0000-000000000000');
          await supabaseAdmin.schema('stockmarket').from('tournament_stages').delete().neq('id', '00000000-0000-0000-0000-000000000000');
          await supabaseAdmin.schema('stockmarket').from('tournaments').delete().neq('id', '00000000-0000-0000-0000-000000000000');

          const name = (req.body.name) || 'Test Stock Market';
          const entryFee = req.body.entry_fee != null ? parseInt(req.body.entry_fee) : 2400;
          const maxEntries = req.body.max_entries != null ? parseInt(req.body.max_entries) : 200;
          const endGameweek = req.body.end_gameweek != null ? parseInt(req.body.end_gameweek) : 38;
          const isTest = req.body.is_test === true;

          // Real fix: this used to default to a generic 30-minutes-from-
          // creation placeholder, completely disconnected from when real
          // matches actually happen - confirmed as a real, live problem
          // (a real GW2 game had already kicked off while the draft
          // stayed open, since the placeholder deadline was still days
          // away). Uses the real, earliest kickoff of the actual current
          // gameweek instead - hardcoding GW1 specifically would have
          // been wrong here too, since GW1 has already genuinely finished
          // by the time this runs, which would leave the deadline already
          // in the past the instant a new tournament is created.
          const { data: clockRow } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
          const realCurrentGw = clockRow?.current_gameweek || 1;
          const { data: gwMatches } = await masterDb
            .from('matches').select('kickoff_time').eq('gameweek', realCurrentGw).not('kickoff_time', 'is', null);
          const earliestGwKickoff = (gwMatches || []).reduce((min, m) => (!min || m.kickoff_time < min) ? m.kickoff_time : min, null);
          const closesAt = (earliestGwKickoff && new Date(earliestGwKickoff).getTime() > Date.now())
            ? earliestGwKickoff
            : new Date(Date.now() + 30 * 60 * 1000).toISOString();

          const { data: newTournament, error: createErr } = await supabaseAdmin
            .schema('stockmarket').from('tournaments')
            .insert({
              name, description: 'description', gameweek: 1, end_gameweek: endGameweek,
              entry_fee: entryFee, max_entries: maxEntries, status: 'upcoming', is_test: isTest,
              closes_at: closesAt
            })
            .select('id').single();
          if (createErr) throw createErr;

          await masterDb.from('master_clock').update({ current_gameweek: 1 }).eq('id', 'current');

          return res.status(200).json({ success: true, tournament_id: newTournament.id });
        } catch (err) {
          console.error('stockmarket_full_reset error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'stockmarket_force_close') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id: closeTournamentId } = req.body;
        if (!closeTournamentId) return res.status(400).json({ error: 'tournament_id is required' });

        try {
          await supabaseAdmin.schema('stockmarket').from('tournaments')
            .update({ closes_at: new Date(Date.now() - 60000).toISOString() })
            .eq('id', closeTournamentId);

          // Immediately initialize (lock squads, go live) rather than
          // relying on the next real user's page visit to lazily trigger
          // it — confirmed as a real bug: the button reported "market
          // open" while squads sat genuinely unlocked and status stayed
          // 'upcoming' until someone happened to load the live page.
          await initializeStockMarket(supabaseAdmin, masterDb, closeTournamentId);

          return res.status(200).json({ success: true });
        } catch (err) {
          console.error('stockmarket_force_close error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // TEMPORARY TEST TOOL — delete after testing. Creates N test user
      // accounts via Supabase's admin auth API, for large-scale testing.
      if (action === 'stockmarket_create_test_users') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { count } = req.body;
        const n = Math.min(Math.max(parseInt(count) || 0, 1), 50);

        try {
          const created = [];
          for (let i = 1; i <= n; i++) {
            const email = `loadtest${i}@stocktest.local`;
            const { data: existingUser } = await supabaseAdmin.from('users').select('id').eq('email', email).maybeSingle();
            if (existingUser) { created.push(existingUser.id); continue; }

            const { data: newUser, error: createErr } = await supabaseAdmin.auth.admin.createUser({
              email, password: `LoadTest${i}!2026`, email_confirm: true
            });
            if (createErr) { console.error(`Failed to create ${email}:`, createErr); continue; }

            const { error: profileErr } = await supabaseAdmin.from('users').insert({
              id: newUser.user.id, username: `loadtest${i}`, display_name: `Load Test ${i}`, email
            });
            if (profileErr) { console.error(`Failed to create profile for ${email}:`, profileErr); continue; }

            created.push(newUser.user.id);
          }
          return res.status(200).json({ success: true, created: created.length, user_ids: created });
        } catch (err) {
          console.error('stockmarket_create_test_users error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'stockmarket_seed_squads') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id: seedTournamentId, user_ids } = req.body;
        if (!seedTournamentId || !Array.isArray(user_ids) || user_ids.length === 0) {
          return res.status(400).json({ error: 'tournament_id and a non-empty user_ids array are required' });
        }

        try {
          const { data: teamRows } = await masterDb.from('teams').select('id, name');
          const teamNameById = {};
          (teamRows || []).forEach(t => { teamNameById[t.id] = t.name; });

          const { data: playerRows } = await masterDb.from('players').select('id, web_name, element_type, team').limit(700);
          const byPosition = { 1: [], 2: [], 3: [], 4: [] };
          (playerRows || []).forEach(p => { if (byPosition[p.element_type]) byPosition[p.element_type].push(p); });

          const targetUserIds = user_ids.filter(uid => uid !== user.id); // never touch your own squad

          // Fetch existing entries in bulk first — existing ones must
          // keep their real current_value/start_value/last_week_value
          // rather than being reset to 0 just because they're being
          // re-seeded with a fresh squad.
          const { data: existingRows } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('id, user_id, squad_players, squad_locked, current_value, start_value, last_week_value')
            .eq('tournament_id', seedTournamentId).in('user_id', targetUserIds);
          const existingByUser = {};
          (existingRows || []).forEach(e => { existingByUser[e.user_id] = e; });

          // Stock Market is a one-time draft, not a weekly re-pick — this
          // tool is only ever meant to run once, for accounts that don't
          // have a squad yet. Running it again with no guard would
          // silently generate and overwrite EVERY existing account's
          // real squad with a brand new random one, discarding genuine
          // portfolio history and re-unlocking them. Confirmed as a real
          // risk, not hypothetical — caught before it corrupted a live
          // test tournament.
          const alreadySeededCount = targetUserIds.filter(uid => {
            const e = existingByUser[uid];
            return e && e.squad_players && e.squad_players.length > 0;
          }).length;
          const seedableUserIds = targetUserIds.filter(uid => {
            const e = existingByUser[uid];
            return !e || !e.squad_players || e.squad_players.length === 0;
          });

          const results = [];
          const entryRows = [];
          for (const uid of seedableUserIds) {
            // 1 GK, 1 DEF, 1 MID, 1 FWD, then 2 more from DEF/MID/FWD at random.
            const picks = [];
            const usedIds = new Set();
            const pickRandom = (pool) => {
              const eligible = pool.filter(p => !usedIds.has(p.id));
              const chosen = eligible[Math.floor(Math.random() * eligible.length)];
              usedIds.add(chosen.id);
              return chosen;
            };

            picks.push({ p: pickRandom(byPosition[1]), pos: 'gk' });
            picks.push({ p: pickRandom(byPosition[2]), pos: 'def' });
            picks.push({ p: pickRandom(byPosition[3]), pos: 'mid' });
            picks.push({ p: pickRandom(byPosition[4]), pos: 'fwd' });
            for (let i = 0; i < 2; i++) {
              const flexType = [2, 3, 4][Math.floor(Math.random() * 3)];
              const posKey = { 2: 'def', 3: 'mid', 4: 'fwd' }[flexType];
              picks.push({ p: pickRandom(byPosition[flexType]), pos: posKey });
            }

            const squad_players = picks.map(({ p, pos }) => ({
              player_id: p.id, position: pos, name: p.web_name, team: teamNameById[p.team] || '', is_sub: false
            }));

            const existing = existingByUser[uid];
            entryRows.push({
              tournament_id: seedTournamentId, user_id: uid, squad_players, squad_locked: false,
              current_value: existing ? existing.current_value : 0,
              start_value: existing ? existing.start_value : 0,
              last_week_value: existing ? existing.last_week_value : 0
            });
            results.push({ user_id: uid, squad: squad_players.map(s => s.name) });
          }

          // One batch upsert instead of a per-user select-then-write loop
          // (this is what made seeding actually slow).
          if (entryRows.length > 0) {
            const { error: upsertErr } = await supabaseAdmin
              .schema('stockmarket').from('tournament_entries')
              .upsert(entryRows, { onConflict: 'tournament_id,user_id' });
            if (upsertErr) throw upsertErr;
            await syncEntryCount(supabaseAdmin, 'stockmarket', seedTournamentId);
          }

          return res.status(200).json({ success: true, seeded: results.length, already_had_squad_skipped: alreadySeededCount, results });
        } catch (err) {
          console.error('stockmarket_seed_squads error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // TEMPORARY TEST TOOL — delete after testing. Enters each given
      // user into the live Predictions tournament (if not already) and
      // submits a random-but-valid prediction for every match in the
      // given gameweek, using the exact same submission shape a real
      // user's form would send.
      if (action === 'predictions_seed_entries') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id: predTournamentId, user_ids: predUserIds, gameweek: predGw } = req.body;
        if (!predTournamentId || !Array.isArray(predUserIds) || predUserIds.length === 0 || !predGw) {
          return res.status(400).json({ error: 'tournament_id, user_ids (array), and gameweek are required' });
        }

        try {
          const { data: gwMatches } = await masterDb
            .from('matches').select('id, home_team, away_team').eq('gameweek', predGw);
          if (!gwMatches || gwMatches.length === 0) {
            return res.status(404).json({ error: `No fixtures found for GW${predGw}` });
          }

          const targetUserIds = predUserIds.filter(uid => uid !== user.id); // never touch your own predictions

          const { data: usersRows } = await usersByIds(supabaseAdmin, targetUserIds, 'id, username');
          const usernameById = {};
          (usersRows || []).forEach(u => { usernameById[u.id] = u.username; });

          // Batch-upsert every entry and every prediction in two calls
          // total instead of a per-user, per-match select-then-write loop
          // (30 users x 10 matches was ~660 sequential round trips — this
          // is what made seeding actually slow).
          const entryRows = targetUserIds.map(uid => ({
            tournament_id: predTournamentId, user_id: uid, username: usernameById[uid] || null, entry_points: 0
          }));
          if (entryRows.length > 0) {
            const { error: entryErr } = await supabaseAdmin
              .schema('predictions').from('tournament_entries')
              .upsert(entryRows, { onConflict: 'tournament_id,user_id', ignoreDuplicates: true });
            if (entryErr) throw entryErr;
            await syncEntryCount(supabaseAdmin, 'predictions', predTournamentId);
          }

          const predictionRows = [];
          for (const uid of targetUserIds) {
            for (const m of gwMatches) {
              const outcome = ['H', 'D', 'A'][Math.floor(Math.random() * 3)];
              let homeScore, awayScore;
              if (outcome === 'H') { homeScore = 1 + Math.floor(Math.random() * 3); awayScore = Math.floor(Math.random() * homeScore); }
              else if (outcome === 'A') { awayScore = 1 + Math.floor(Math.random() * 3); homeScore = Math.floor(Math.random() * awayScore); }
              else { homeScore = awayScore = Math.floor(Math.random() * 3); }

              predictionRows.push({
                user_id: uid, match_id: m.id, gameweek: predGw, predicted_result: outcome,
                home_score: homeScore, away_score: awayScore,
                home_team: m.home_team, away_team: m.away_team, username: usernameById[uid] || null
              });
            }
          }

          if (predictionRows.length > 0) {
            const { error: predErr } = await supabaseAdmin
              .schema('predictions').from('predictions')
              .upsert(predictionRows, { onConflict: 'user_id,match_id' });
            if (predErr) throw predErr;
          }

          return res.status(200).json({ success: true, seeded: targetUserIds.length, matches: gwMatches.length });
        } catch (err) {
          console.error('predictions_seed_entries error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // TEMPORARY TEST TOOL — delete after testing. Enters each given
      // user into the live LMS tournament (if not already) and submits a
      // random pick from the given gameweek's fixtures, avoiding any team
      // that user has already picked in an earlier gameweek — same
      // no-reuse rule the real pick page enforces.
      if (action === 'lms_seed_entries') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id: lmsTournamentId, user_ids: lmsUserIds, gameweek: lmsGw } = req.body;
        if (!lmsTournamentId || !Array.isArray(lmsUserIds) || lmsUserIds.length === 0 || !lmsGw) {
          return res.status(400).json({ error: 'tournament_id, user_ids (array), and gameweek are required' });
        }

        try {
          const { data: gwMatches } = await masterDb
            .from('matches').select('home_team, away_team').eq('gameweek', lmsGw);
          if (!gwMatches || gwMatches.length === 0) {
            return res.status(404).json({ error: `No fixtures found for GW${lmsGw}` });
          }
          const teamsThisWeek = [];
          gwMatches.forEach(m => { teamsThisWeek.push(m.home_team, m.away_team); });

          const targetUserIds = lmsUserIds.filter(uid => uid !== user.id); // never touch your own pick

          // Fetch everything needed in bulk (2 queries for up to 30 users)
          // instead of a per-user select-then-write loop — this is what
          // made seeding actually slow.
          const { data: existingEntries } = await supabaseAdmin
            .schema('lms').from('tournament_entries')
            .select('id, user_id, is_eliminated').eq('tournament_id', lmsTournamentId).in('user_id', targetUserIds);
          const entryByUser = {};
          (existingEntries || []).forEach(e => { entryByUser[e.user_id] = e; });

          const { data: allPastPicks } = await supabaseAdmin
            .schema('lms').from('picks')
            .select('user_id, team').eq('tournament_id', lmsTournamentId).in('user_id', targetUserIds).neq('gameweek', lmsGw);
          const pastPicksByUser = {};
          (allPastPicks || []).forEach(p => {
            if (!pastPicksByUser[p.user_id]) pastPicksByUser[p.user_id] = new Set();
            pastPicksByUser[p.user_id].add(p.team);
          });

          const newEntryRows = targetUserIds
            .filter(uid => !entryByUser[uid])
            .map(uid => ({ tournament_id: lmsTournamentId, user_id: uid, is_eliminated: false }));
          if (newEntryRows.length > 0) {
            const { error: entryErr } = await supabaseAdmin
              .schema('lms').from('tournament_entries')
              .upsert(newEntryRows, { onConflict: 'tournament_id,user_id', ignoreDuplicates: true });
            if (entryErr) throw entryErr;
            await syncEntryCount(supabaseAdmin, 'lms', lmsTournamentId);
          }

          const pickRows = [];
          const results = [];
          let skippedEliminated = 0;
          for (const uid of targetUserIds) {
            const entry = entryByUser[uid];
            if (entry && entry.is_eliminated) {
              results.push({ user_id: uid, skipped: 'already eliminated' });
              skippedEliminated++;
              continue;
            }
            const alreadyUsed = pastPicksByUser[uid] || new Set();
            const eligible = teamsThisWeek.filter(t => !alreadyUsed.has(t));
            const pool = eligible.length > 0 ? eligible : teamsThisWeek; // fallback if genuinely nothing left
            const pick = pool[Math.floor(Math.random() * pool.length)];
            pickRows.push({ tournament_id: lmsTournamentId, user_id: uid, gameweek: lmsGw, team: pick });
            results.push({ user_id: uid, picked: pick });
          }

          if (pickRows.length > 0) {
            const { error: pickErr } = await supabaseAdmin
              .schema('lms').from('picks')
              .upsert(pickRows, { onConflict: 'tournament_id,user_id,gameweek' });
            if (pickErr) throw pickErr;
          }

          return res.status(200).json({ success: true, seeded: pickRows.length, already_eliminated_skipped: skippedEliminated, results });
        } catch (err) {
          console.error('lms_seed_entries error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // TEMPORARY TEST TOOL — delete after testing. Enters each given
      // user into the live Fantasy tournament (if not already) with a
      // valid random 15-player squad (2 GK, 5 DEF, 5 MID, 3 FWD) within
      // the real £100.0m budget, same rules the join action itself
      // enforces. Biases toward the cheaper half of each position's pool
      // so 15 random picks comfortably stay under budget without needing
      // a full optimizer — fine for test data, not trying to build
      // competitive squads.
      if (action === 'fantasy_seed_entries') {
        const { data: caller } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
        if (!caller || !caller.is_admin) return res.status(403).json({ error: 'Admin access required' });

        const { tournament_id: fmTournamentId, user_ids: fmUserIds } = req.body;
        if (!fmTournamentId || !Array.isArray(fmUserIds) || fmUserIds.length === 0) {
          return res.status(400).json({ error: 'tournament_id and user_ids (array) are required' });
        }

        try {
          const { data: allPlayers } = await masterDb
            .from('players').select('id, element_type, now_cost').limit(700);
          const byPosition = { 1: [], 2: [], 3: [], 4: [] };
          (allPlayers || []).forEach(p => { if (byPosition[p.element_type]) byPosition[p.element_type].push(p); });
          Object.values(byPosition).forEach(pool => pool.sort((a, b) => (a.now_cost || 0) - (b.now_cost || 0)));

          const needed = { 1: 2, 2: 5, 3: 5, 4: 3 };

          const buildSquad = () => {
            const squad = [];
            const usedIds = new Set();
            for (const [type, count] of Object.entries(needed)) {
              const pool = byPosition[type];
              // Bias toward the cheaper half so 15 picks comfortably fit
              // the £100.0m budget without a full knapsack solve.
              const cheaperHalf = pool.slice(0, Math.max(count, Math.ceil(pool.length * 0.5)));
              const available = cheaperHalf.filter(p => !usedIds.has(p.id));
              const shuffled = [...available].sort(() => Math.random() - 0.5);
              for (let i = 0; i < count; i++) {
                const pick = shuffled[i % shuffled.length];
                squad.push(pick);
                usedIds.add(pick.id);
              }
            }
            return squad;
          };

          const targetUserIds = fmUserIds.filter(uid => uid !== user.id); // never touch your own squad

          // The exact same protection Stock Market's seed action has —
          // this used to have none at all, meaning re-running it for a
          // later gameweek silently overwrote every account's existing
          // squad AND reset their real, accumulated entry_points back to
          // zero. Confirmed as a real, severe bug: it wiped out 33 real
          // test accounts' genuine GW1 Fantasy results the moment this
          // was called a second time for GW2.
          const { data: existingFmRows } = await supabaseAdmin
            .schema('fantasy').from('tournament_entries')
            .select('user_id, squad_players')
            .eq('tournament_id', fmTournamentId).in('user_id', targetUserIds);
          const alreadyHasSquad = new Set(
            (existingFmRows || []).filter(e => e.squad_players && e.squad_players.length > 0).map(e => e.user_id)
          );
          const seedableUserIds = targetUserIds.filter(uid => !alreadyHasSquad.has(uid));

          const entryRows = [];
          const results = [];
          for (const uid of seedableUserIds) {
            let squad = buildSquad();
            let totalCost = squad.reduce((sum, p) => sum + (p.now_cost || 0), 0);
            // Extremely unlikely with the cheaper-half bias, but re-roll
            // once if it somehow still went over budget rather than fail.
            if (totalCost > 1000) {
              squad = buildSquad();
              totalCost = squad.reduce((sum, p) => sum + (p.now_cost || 0), 0);
            }

            const squad_players = squad.map(p => p.id);
            const captain_id = squad_players[Math.floor(Math.random() * squad_players.length)];

            entryRows.push({
              tournament_id: fmTournamentId, user_id: uid, squad_players, captain_id,
              entered_at: new Date().toISOString(), entry_points: 0
            });
            results.push({ user_id: uid, squad_cost: (totalCost / 10).toFixed(1) });
          }

          // One batch upsert instead of a per-user select-then-write loop
          // (this is what made seeding actually slow).
          if (entryRows.length > 0) {
            const { error: upsertErr } = await supabaseAdmin
              .schema('fantasy').from('tournament_entries')
              .upsert(entryRows, { onConflict: 'tournament_id,user_id' });
            if (upsertErr) throw upsertErr;
            await syncEntryCount(supabaseAdmin, 'fantasy', fmTournamentId);
          }

          return res.status(200).json({ success: true, seeded: results.length, already_had_squad_skipped: alreadyHasSquad.size, results });
        } catch (err) {
          console.error('fantasy_seed_entries error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      if (action === 'join') {
        try {
          console.log('Join action - tournament_id:', tournament_id, 'user_id:', user.id, 'schema:', schemaName);
          
          if (!tournament_id) {
            return res.status(400).json({ error: 'tournament_id is required' });
          }

          // Check if tournament exists and is open
          const { data: tournament, error: tournamentError } = await supabase
            .schema(schemaName).from('tournaments')
            .select('*')
            .eq('id', tournament_id)
            .single();

          if (tournamentError || !tournament) {
            return res.status(404).json({ error: 'Tournament not found' });
          }

          // Stock Market's drafting phase happens BEFORE the market goes
          // live (status starts 'upcoming' and only flips to 'live' once
          // the draft deadline passes) — Darts and Champions League have
          // the same situation while bracket/matchday predictions are
          // still open. Predictions/LMS/Fantasy now get the same genuine
          // 'upcoming' registering phase too (see the 'create' action) -
          // this was the real cause of a fresh 'upcoming' LMS tournament
          // showing a working "Enter Now" button that then rejected the
          // actual join with "not open for entries", since this list
          // hadn't been updated to match.
          const entriesOpen = (tournament.status === 'upcoming' || tournament.status === 'live');

          if (!entriesOpen) {
            return res.status(400).json({ error: 'Tournament is not open for entries' });
          }

          // Real, explicit deadline guard — confirmed as a genuine gap: a
          // brand-new user (no existing entry row) submitting a squad for
          // the first time has no squad_locked value to check, so the
          // check above alone would have let a late FIRST draft through
          // even after the market already went live. The one-time
          // initializeStockMarket pass (which sets everyone's real
          // starting value) never runs again, so a late entry accepted
          // here would be silently and permanently stuck at £0.00 across
          // every player, with no error ever shown. A fresh draft
          // specifically must land while the tournament is still
          // genuinely 'upcoming' — squad EDITS to an already-drafted
          // entry are separately protected by the squad_locked check
          // just below, so this only blocks a first-time late draft.
          if (schemaName === 'stockmarket' && squad_players !== undefined && tournament.status !== 'upcoming') {
            return res.status(403).json({ error: 'The draft window has closed — this tournament is already live.' });
          }

          // Real, confirmed gap: LMS's tournament.status stays 'live' for
          // the entire season (GW1 through the final gameweek), but
          // closes_at specifically reflects only GW1's own deadline -
          // entriesOpen above never actually checks it. Without this,
          // anyone could join at any point all season, completely
          // skipping the mandatory first pick everyone else risked
          // elimination on. Confirmed as a real, live case: a user joined
          // 4 days after the GW1 deadline with zero GW1 pick recorded,
          // and was already participating normally in GW2 as if nothing
          // had happened. Only blocks a genuinely NEW entry - an existing
          // entrant continuing to a later gameweek's pick is untouched.
          if (schemaName === 'lms') {
            const { data: existingLmsEntry } = await supabaseAdmin
              .schema('lms').from('tournament_entries')
              .select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
            if (!existingLmsEntry && tournament.closes_at && Date.now() >= new Date(tournament.closes_at).getTime()) {
              return res.status(403).json({ error: 'Entries closed — this tournament has already started.' });
            }
          }

          // Same real, confirmed gap as LMS above - predictions.status also
          // stays 'live' for the tournament's whole run, and entriesOpen
          // never checks closes_at. Unlike LMS this isn't an elimination
          // exploit (a late joiner just scores 0 for matches already
          // played), but the gap is real and confirmed - no known
          // exploitation yet, closing it before it becomes one. Genuinely
          // generic - many predictions tournaments run sequentially across
          // a season (e.g. one for GW1-8, the next for GW9-16), each with
          // its own closes_at, so this checks THIS tournament's own
          // deadline, never a hardcoded gameweek number.
          if (schemaName === 'predictions') {
            const { data: existingPredictionsEntry } = await supabaseAdmin
              .schema('predictions').from('tournament_entries')
              .select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
            if (!existingPredictionsEntry && tournament.closes_at && Date.now() >= new Date(tournament.closes_at).getTime()) {
              return res.status(403).json({ error: 'Entries closed — this tournament has already started.' });
            }
          }

          // Same real, confirmed gap as LMS and Predictions above - and
          // confirmed as a genuine, live case here too (a user with zero
          // GW1 points on record joined well after that gameweek's
          // deadline). Same generic pattern - checks this specific
          // tournament's own closes_at, never a hardcoded gameweek.
          if (schemaName === 'fantasy') {
            const { data: existingFantasyEntry } = await supabaseAdmin
              .schema('fantasy').from('tournament_entries')
              .select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
            if (!existingFantasyEntry && tournament.closes_at && Date.now() >= new Date(tournament.closes_at).getTime()) {
              return res.status(403).json({ error: 'Entries closed — this tournament has already started.' });
            }
          }

          // Same real gap as LMS/Predictions/Fantasy above, closed here
          // too. Champions League's tournament.closes_at was designed
          // from the start as the overall entry deadline (matchday-level
          // deadlines are handled separately, per-match, in cl_submit_pick)
          // but was never actually wired up to a real check until now -
          // entriesOpen alone would have let someone join partway through
          // the league phase, well after Matchday 1's real deadline.
          if (schemaName === 'champions_league') {
            const { data: existingClEntry } = await supabaseAdmin
              .schema('champions_league').from('tournament_entries')
              .select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
            if (!existingClEntry && tournament.closes_at && Date.now() >= new Date(tournament.closes_at).getTime()) {
              return res.status(403).json({ error: 'Entries closed — this tournament has already started.' });
            }
          }

          // Same real gap as LMS/Predictions/Fantasy/Champions League
          // above, closed here too - darts never got this same fix,
          // confirmed directly while checking every tournament type per
          // an explicit request to verify nobody can join a running
          // tournament anywhere on the site.
          if (schemaName === 'darts') {
            const { data: existingDartsEntry } = await supabaseAdmin
              .schema('darts').from('tournament_entries')
              .select('id').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
            if (!existingDartsEntry && tournament.closes_at && Date.now() >= new Date(tournament.closes_at).getTime()) {
              return res.status(403).json({ error: 'Entries closed — this tournament has already started.' });
            }
          }

          const entryPayload = {
            tournament_id: tournament_id,
            user_id: user.id,
            entered_at: new Date().toISOString()
          };

          // Fantasy Manager: squad_players is optional — omitting it just
          // "enters" the tournament with no squad yet. If it IS provided
          // (saving/editing a squad), validate it and check the lock first.
          if (schemaName === 'fantasy' && squad_players !== undefined) {
            const lock = await getFantasyLockStatus(masterDb);
            if (lock.locked) {
              return res.status(403).json({ error: lock.reason || 'Squad is currently locked.', lock });
            }

            if (!Array.isArray(squad_players) || squad_players.length !== 15) {
              return res.status(400).json({ error: 'squad_players must be an array of 15 player ids' });
            }
            const uniqueIds = new Set(squad_players);
            if (uniqueIds.size !== 15) {
              return res.status(400).json({ error: 'squad_players must not contain duplicates' });
            }
            if (!captain_id || !uniqueIds.has(captain_id)) {
              return res.status(400).json({ error: 'captain_id must be one of the squad_players' });
            }

            const { data: squadRows, error: squadError } = await masterDb
              .from('players')
              .select('id, element_type, now_cost')
              .in('id', squad_players);

            if (squadError) {
              return res.status(500).json({ error: 'Failed to validate squad', details: squadError.message });
            }
            if (!squadRows || squadRows.length !== 15) {
              return res.status(400).json({ error: 'One or more player ids were not recognised' });
            }

            const counts = { 1: 0, 2: 0, 3: 0, 4: 0 }; // GK, DEF, MID, FWD
            let totalCost = 0;
            squadRows.forEach(p => {
              counts[p.element_type] = (counts[p.element_type] || 0) + 1;
              totalCost += p.now_cost || 0;
            });

            if (counts[1] !== 2 || counts[2] !== 5 || counts[3] !== 5 || counts[4] !== 3) {
              return res.status(400).json({
                error: 'Squad must be exactly 2 GK, 5 DEF, 5 MID, 3 FWD',
                counts
              });
            }
            if (totalCost > 1000) { // now_cost is in tenths of £m — 1000 = £100.0m
              return res.status(400).json({ error: `Squad costs £${(totalCost/10).toFixed(1)}m, budget is £100.0m` });
            }

            entryPayload.squad_players = squad_players;
            entryPayload.captain_id = captain_id;
          }

          // Stock Market: squad_players optional on first join (just enters
          // the tournament); if provided, validate the 6-player draft.
          // Once the draft phase ends, getStockMarketLockStatus() flips
          // squad_locked permanently — this branch is only reachable while
          // still in the drafting phase.
          if (schemaName === 'stockmarket' && squad_players !== undefined) {
            const { data: existingEntry } = await supabaseAdmin
              .schema('stockmarket').from('tournament_entries')
              .select('squad_locked')
              .eq('tournament_id', tournament_id)
              .eq('user_id', user.id)
              .maybeSingle();

            if (existingEntry && existingEntry.squad_locked) {
              return res.status(403).json({ error: 'Your squad is locked — the draft window has closed.' });
            }

            if (!Array.isArray(squad_players) || squad_players.length !== 6) {
              return res.status(400).json({ error: 'squad_players must be an array of exactly 6 player ids' });
            }
            const uniqueIds = new Set(squad_players);
            if (uniqueIds.size !== 6) {
              return res.status(400).json({ error: 'squad_players must not contain duplicates' });
            }

            const { data: squadRows, error: squadError } = await masterDb
              .from('players')
              .select('id, web_name, element_type, team, status')
              .in('id', squad_players);

            if (squadError) {
              return res.status(500).json({ error: 'Failed to validate squad', details: squadError.message });
            }
            if (!squadRows || squadRows.length !== 6) {
              return res.status(400).json({ error: 'One or more player ids were not recognised' });
            }

            const injuredPicks = squadRows.filter(p => p.status === 'i');
            if (injuredPicks.length > 0) {
              return res.status(400).json({
                error: `Can't draft ${injuredPicks.map(p => p.web_name).join(', ')} — currently injured.`,
                injured_player_ids: injuredPicks.map(p => p.id)
              });
            }

            // element_type: 1=GK, 2=DEF, 3=MID, 4=FWD (standard FPL mapping)
            const counts = { 1: 0, 2: 0, 3: 0, 4: 0 };
            squadRows.forEach(p => { counts[p.element_type] = (counts[p.element_type] || 0) + 1; });

            if (counts[1] !== 1) {
              return res.status(400).json({ error: 'Squad must include exactly 1 goalkeeper', counts });
            }
            if (counts[2] < 1 || counts[3] < 1 || counts[4] < 1) {
              return res.status(400).json({
                error: 'Squad must include at least 1 defender, 1 midfielder and 1 forward',
                counts
              });
            }

            const { data: teamRowsForSquad } = await masterDb.from('teams').select('id, name');
            const teamNameByIdForSquad = {};
            (teamRowsForSquad || []).forEach(t => { teamNameByIdForSquad[t.id] = t.name; });

            entryPayload.squad_players = squad_players.map(pid => {
              const p = squadRows.find(r => r.id === pid);
              return {
                player_id: pid,
                position: POSITION_KEY[p.element_type] || p.element_type,
                name: p.web_name,
                team: teamNameByIdForSquad[p.team] || '',
                value: 0,                // set once the market actually initializes
                acquired_gameweek: null, // set once the market actually initializes
                is_sub: false
              };
            });
          }

          // Try insert first; if the user already has an entry (unique
          // constraint on tournament_id+user_id), update it instead so a
          // Fantasy Manager squad can be edited before the deadline.
          // (Stock Market doesn't have an entry_points column — it tracks
          // current_value/start_value instead — so only add entry_points
          // for the schemas that actually have it.)
          const insertPayload = schemaName === 'stockmarket'
            ? { ...entryPayload }
            : { ...entryPayload, entry_points: 0 };

          let entry, entryError;
          ({ data: entry, error: entryError } = await supabaseAdmin
            .schema(schemaName).from('tournament_entries')
            .insert(insertPayload)
            .select()
            .single());

          if (entryError && entryError.code === '23505') {
            // Already entered — update existing row instead (squad edits etc.)
            // Real bug fixed here: this used to reuse entryPayload, which
            // still carries entered_at set to right now - silently
            // overwriting a genuinely early, legitimate join's original
            // timestamp every time someone just edited their squad,
            // making it look like a fresh late join that never happened.
            const { entered_at, ...updatePayload } = entryPayload;
            ({ data: entry, error: entryError } = await supabaseAdmin
              .schema(schemaName).from('tournament_entries')
              .update(updatePayload)
              .eq('tournament_id', tournament_id)
              .eq('user_id', user.id)
              .select()
              .single());
          } else if (!entryError) {
            // Recompute from the real table instead of incrementing a
            // cached number — correct even if two people join at the
            // exact same moment, unlike a naive +1 which could race.
            await syncEntryCount(supabaseAdmin, schemaName, tournament_id);

            // Charge the entry fee to the user's wallet ledger — a "promise
            // to pay" record, not a real payment. No money moves here; this
            // just tracks what they now owe. Admin settles it later via the
            // Payments & Bookkeeping panel in /admin. Only fires on a truly
            // NEW entry (this branch), never when an existing entry is
            // updated (e.g. editing a Fantasy squad, drafting Stock Market)
            // — otherwise a user would be charged again every time they
            // saved changes to something they'd already entered.
            //
            // is_test genuinely skips ONLY the wallet charge - entry_fee
            // itself stays completely real and untouched, since Stock
            // Market derives each drafted player's starting value directly
            // from entry_fee (÷6) - zeroing entry_fee to avoid charging
            // would have silently broken the whole draft mechanic instead.
            // LMS restart: players from the tournament it restarts rejoin at rejoin_fee.
            let feeToCharge = tournament.entry_fee, feeLabel = 'Entry fee';
            if (schemaName === 'lms' && tournament.restart_of && await lmsWasInTournament(supabaseAdmin, tournament.restart_of, user.id)) {
              feeToCharge = tournament.rejoin_fee ?? tournament.entry_fee;
              feeLabel = 'Rejoin fee';
            }
            if (feeToCharge && feeToCharge > 0 && !tournament.is_test) {
              const { error: walletError } = await supabaseAdmin
                .from('wallet_transactions')
                .insert({
                  user_id: user.id,
                  type: 'entry_fee',
                  amount: feeToCharge,
                  tournament_type: schemaName,
                  tournament_id: tournament_id,
                  description: `${feeLabel} — ${tournament.name}`
                });
              if (walletError) console.error('Failed to record wallet entry_fee charge:', walletError);
            }
          }

          console.log('Join/update result:', entry, 'Error:', entryError);

          if (entryError) {
            return res.status(400).json({ error: entryError.message });
          }
          
          return res.status(200).json({ success: true, entry });
          
        } catch (err) {
          console.error('Join handler crash:', err.message);
          return res.status(500).json({ error: err.message });
        }
      }

      // Stock Market: open a pack (starter draft, or a targeted transfer
      // pack after selling). Doesn't commit anything — just returns
      // candidates for the user to choose from.
      if (action === 'stockmarket_open_pack') {
        try {
          if (!tournament_id) return res.status(400).json({ error: 'tournament_id is required' });

          const { data: config } = await supabaseAdmin
            .schema('stockmarket').from('config')
            .select('*').eq('tournament_id', tournament_id).maybeSingle();

          const mode = position ? 'transfer' : 'starter';
          if (mode === 'transfer' && !pack_type) {
            return res.status(400).json({ error: 'pack_type is required for a transfer pack' });
          }

          const candidates = await buildCandidatePool(supabaseAdmin, masterDb, tournament_id, config || {},
            mode === 'starter' ? { mode: 'starter' } : { mode: 'transfer', packType: pack_type, position });

          // Same waiver check as the actual buy — the preview needs to
          // show the real £0 fee before the user commits, not just
          // charge £0 silently after the confirm dialog already told
          // them the wrong (normal) price.
          let packFee = mode === 'transfer' ? packPriceFor(config, pack_type) : null;
          if (mode === 'transfer' && user && user.id) {
            const { data: myEntryForFee } = await supabaseAdmin
              .schema('stockmarket').from('tournament_entries')
              .select('squad_players').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
            const mySlot = (myEntryForFee && myEntryForFee.squad_players || []).find(s => s.empty && s.position === position);
            if (mySlot && mySlot.force_sold_reason === 'left_premier_league') packFee = 0;
          }

          return res.status(200).json({ candidates, mode, pack_fee: packFee });
        } catch (err) {
          console.error('stockmarket_open_pack error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Admin: upload a manually-sourced photo for a player whose FPL
      // photo is confirmed missing. Uploads to Supabase Storage (so it's
      // live immediately, no git commit/redeploy needed) and points that
      // player's photo at it from then on, everywhere in the app.
      if (action === 'upload_player_photo') {
        try {
          const authHeader = req.headers.authorization;
          if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
          const token = authHeader.replace('Bearer ', '');
          const { data: { user: upUser }, error: upAuthError } = await supabaseAdmin.auth.getUser(token);
          if (upAuthError || !upUser) return res.status(401).json({ error: 'Invalid token' });
          const { data: upCaller } = await supabaseAdmin.from('users').select('is_admin').eq('id', upUser.id).maybeSingle();
          if (!upCaller || !upCaller.is_admin) return res.status(403).json({ error: 'Admin access required' });

          const { player_id: uploadPlayerId, image_base64, file_ext } = req.body;
          if (!uploadPlayerId || !image_base64) {
            return res.status(400).json({ error: 'player_id and image_base64 are required' });
          }
          const ext = (file_ext || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
          const path = `${uploadPlayerId}.${ext}`;
          const buffer = Buffer.from(image_base64, 'base64');
          if (buffer.length > 5 * 1024 * 1024) {
            return res.status(400).json({ error: 'Image too large (5MB max)' });
          }

          const { error: uploadError } = await masterDb.storage
            .from('player-photos')
            .upload(path, buffer, { contentType: `image/${ext === 'jpg' ? 'jpeg' : ext}`, upsert: true });
          if (uploadError) {
            return res.status(500).json({ error: 'Upload failed', detail: uploadError.message });
          }

          const { data: publicUrlData } = masterDb.storage.from('player-photos').getPublicUrl(path);
          const publicUrl = publicUrlData.publicUrl;

          const { error: dbError } = await masterDb
            .from('players')
            .update({ custom_photo_url: publicUrl, photo_verified: true })
            .eq('id', uploadPlayerId);
          if (dbError) {
            return res.status(500).json({ error: 'Uploaded but failed to save to player record', detail: dbError.message });
          }

          return res.status(200).json({ ok: true, photo_url: publicUrl });
        } catch (err) {
          console.error('upload_player_photo error:', err);
          return res.status(500).json({ error: 'Failed to upload photo', detail: err.message });
        }
      }

      // User uploads their own profile picture - same proven pattern as
      // upload_player_photo (base64 in, Supabase Storage, public URL
      // back), but self-service: any logged-in user can set their own,
      // scoped to their own user_id so uploads can never collide with
      // or overwrite anyone else's.
      // ================= Bet Challenges =================
      // Tracking only - no money moves through GB Hub. The owner posts each
      // bet (the whole running amount rolls into the next one) and marks it
      // won / lost; an admin can fix any result or remove anything.
      if (typeof action === 'string' && action.indexOf('challenge_') === 0) {
        try {
          const { data: meRow } = await supabaseAdmin.from('users').select('is_admin').eq('id', user.id).maybeSingle();
          const isAdmin = !!(meRow && meRow.is_admin);
          const body = req.body || {};
          const getCh = async (id) => { const { data } = await supabaseAdmin.from('bet_challenges').select('*').eq('id', id).maybeSingle(); return data; };
          const getBets = async (id) => { const { data } = await supabaseAdmin.from('bet_challenge_bets').select('*').eq('challenge_id', id).order('step', { ascending: true }); return data || []; };
          const pounds = (p) => '£' + (p / 100).toFixed(p % 100 ? 2 : 0);

          if (action === 'challenge_create') {
            const start = Math.round(Number(body.start_amount));
            const target = Math.round(Number(body.target_amount));
            if (!Number.isFinite(start) || start < 100 || start > 100000) return res.status(400).json({ error: 'Starting amount must be between £1 and £1,000' });
            if (!Number.isFinite(target) || target <= start || target > 10000000) return res.status(400).json({ error: 'The target must be more than the starting amount (up to £100,000)' });
            const { count: active } = await supabaseAdmin.from('bet_challenges').select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('status', 'active');
            if ((active || 0) >= 3) return res.status(400).json({ error: 'You already have 3 challenges running — finish or end one first' });
            const title = String(body.title || '').trim().slice(0, 60) || `${pounds(start)} to ${pounds(target)}`;
            const { data: ch, error } = await supabaseAdmin.from('bet_challenges')
              .insert({ user_id: user.id, title, start_amount: start, target_amount: target, current_amount: start }).select().single();
            if (error) return res.status(500).json({ error: 'Could not start the challenge', detail: error.message });
            return res.status(200).json({ ok: true, challenge: ch });
          }

          const chId = body.challenge_id;
          let ch = chId ? await getCh(chId) : null;
          let bet = null;
          if (body.bet_id) {
            const { data } = await supabaseAdmin.from('bet_challenge_bets').select('*').eq('id', body.bet_id).maybeSingle();
            bet = data;
            if (!bet) return res.status(404).json({ error: 'Bet not found' });
            ch = await getCh(bet.challenge_id);
          }
          if (!ch) return res.status(404).json({ error: 'Challenge not found' });
          const isOwner = ch.user_id === user.id;

          if (action === 'challenge_follow') {
            if (isOwner) return res.status(400).json({ error: "You can't follow your own challenge" });
            if (body.follow === false) {
              await supabaseAdmin.from('bet_challenge_follows').delete().eq('challenge_id', ch.id).eq('user_id', user.id);
              return res.status(200).json({ ok: true, following: false });
            }
            await supabaseAdmin.from('bet_challenge_follows').upsert({ challenge_id: ch.id, user_id: user.id, last_seen_at: new Date().toISOString() }, { onConflict: 'challenge_id,user_id' });
            return res.status(200).json({ ok: true, following: true });
          }

          if (!isOwner && !isAdmin) return res.status(403).json({ error: 'Only the person who started this challenge can change it' });
          const bets = await getBets(ch.id);
          const latest = bets[bets.length - 1] || null;

          if (action === 'challenge_add_bet') {
            if (!isOwner) return res.status(403).json({ error: 'Only the person who started this challenge can add bets' });
            if (ch.status !== 'active') return res.status(400).json({ error: 'This challenge has finished' });
            if (latest && latest.status === 'pending') return res.status(400).json({ error: latest.verified ? 'Wait for your last bet to settle before adding the next one' : 'Mark your last bet as won or lost before adding the next one' });
            // Verified Premier League bet: every leg checked against the real fixtures
            let vLegs = null;
            if (body.verified) {
              const raw = Array.isArray(body.legs) ? body.legs.slice(0, VBET_MAX_LEGS + 1) : [];
              if (!raw.length) return res.status(400).json({ error: 'Add at least one selection' });
              if (raw.length > VBET_MAX_LEGS) return res.status(400).json({ error: `Up to ${VBET_MAX_LEGS} selections in one bet` });
              const mIds = [...new Set(raw.map(l => Number(l.match_id)).filter(Number.isFinite))];
              const { data: ms } = await masterDb.from('matches').select('id, gameweek, home_team, away_team, kickoff_time, status').in('id', mIds);
              const gwsV = [...new Set((ms || []).map(m => m.gameweek))];
              const [{ data: teamsV }, { data: gwMs }] = await Promise.all([
                masterDb.from('teams').select('id, name'),
                gwsV.length ? masterDb.from('matches').select('gameweek, home_team, away_team').in('gameweek', gwsV) : Promise.resolve({ data: [] })
              ]);
              const teamIdByName = {}; (teamsV || []).forEach(t => { teamIdByName[t.name] = t.id; });
              const pIds = [...new Set(raw.map(l => Number(l.player_id)).filter(Number.isFinite))];
              const { data: psV } = pIds.length ? await masterDb.from('players').select('id, web_name, team, element_type, status').in('id', pIds) : { data: [] };
              const playerById = {}; (psV || []).forEach(p => { playerById[p.id] = p; });
              vLegs = [];
              for (const r of raw) {
                const m = (ms || []).find(x => x.id === Number(r.match_id));
                const counts = {};
                (gwMs || []).filter(x => m && x.gameweek === m.gameweek).forEach(x => { [x.home_team, x.away_team].forEach(t => { counts[t] = (counts[t] || 0) + 1; }); });
                const twice = new Set(Object.keys(counts).filter(t => counts[t] > 1));
                const out = vbetBuildLeg(r, m, teamIdByName, playerById, twice);
                if (out.error) return res.status(400).json({ error: out.error });
                const key = `${out.leg.match_id}|${out.leg.market}|${out.leg.pick}|${out.leg.line}|${out.leg.player_id}`;
                if (vLegs.some(l => `${l.match_id}|${l.market}|${l.pick}|${l.line}|${l.player_id}` === key)) return res.status(400).json({ error: 'The same selection is in there twice' });
                vLegs.push(out.leg);
              }
              const dec = Math.round(vLegs.reduce((x, l) => x * l.odds_decimal, 1) * 1000) / 1000;
              if (dec > 1001) return res.status(400).json({ error: 'Those odds are too big — keep the whole bet under 1000/1' });
              body.odds = String(dec);
              body.selection = vLegs.map(l => `${l.home} v ${l.away}: ${l.label}`).join('\n');
            }
            if (!vLegs && Number(body.selections) > 4) return res.status(400).json({ error: 'Up to 4 selections per bet — it all has to fit on one screenshot' });
            const odds = parseBetOdds(body.odds);
            if (!odds) return res.status(400).json({ error: 'Enter the odds like 5/4, Evens or 2.25' });
            if (vLegs) odds.text = vLegs.length === 1 ? vLegs[0].odds_text : `${odds.decimal} (${vLegs.length}-fold)`;
            const selection = String(body.selection || '').trim().slice(0, vLegs ? 1500 : 300);
            let shareUrl = String(body.share_url || '').trim();
            if (shareUrl && !/^https?:\/\/[^\s"'<>]{3,500}$/i.test(shareUrl)) return res.status(400).json({ error: "That share link doesn't look right — it should start with https://" });
            shareUrl = shareUrl ? shareUrl.replace(/^http:/i, 'https:') : null;
            if (!selection && !body.image_base64 && !shareUrl) return res.status(400).json({ error: 'Add what the bet is, a picture of the slip, or a share link' });
            let bookmaker = String(body.bookmaker || '').trim().slice(0, 40);
            if (!bookmaker && shareUrl) { try { bookmaker = new URL(shareUrl).hostname.replace(/^www\.|^m\./, ''); } catch (e) {} }
            const step = (latest ? latest.step : 0) + 1;
            let imageUrl = null;
            if (body.image_base64) {
              const ext = String(body.file_ext || 'jpg').replace(/[^a-z]/gi, '').toLowerCase();
              const okExt = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[ext];
              if (!okExt) return res.status(400).json({ error: 'The picture must be a JPG, PNG or WebP' });
              const buf = Buffer.from(String(body.image_base64), 'base64');
              if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Picture too large (5MB max)' });
              const path = `${ch.id}/${step}-${Date.now()}.${ext === 'jpeg' ? 'jpg' : ext}`;
              const { error: upErr } = await supabaseAdmin.storage.from('bet-slips').upload(path, buf, { contentType: okExt, upsert: false });
              if (upErr) return res.status(500).json({ error: 'Picture upload failed', detail: upErr.message });
              imageUrl = supabaseAdmin.storage.from('bet-slips').getPublicUrl(path).data.publicUrl;
            }
            const stake = ch.current_amount;
            const { data: nb, error } = await supabaseAdmin.from('bet_challenge_bets').insert({
              challenge_id: ch.id, user_id: user.id, step, stake, odds_text: odds.text, odds_decimal: odds.decimal,
              potential_return: Math.round(stake * odds.decimal), selection: selection || null, bookmaker: bookmaker || null, share_url: shareUrl, image_url: imageUrl,
              verified: !!vLegs, legs: vLegs, locks_at: vLegs ? vLegs.map(l => l.kickoff).sort()[0] : null,
              selections_count: vLegs ? vLegs.length : Math.min(4, Math.max(1, Math.round(Number(body.selections) || 1)))
            }).select().single();
            if (error) return res.status(500).json({ error: 'Could not save the bet', detail: error.message });
            await supabaseAdmin.from('bet_challenges').update({ updated_at: new Date().toISOString() }).eq('id', ch.id);
            return res.status(200).json({ ok: true, bet: nb });
          }

          if (action === 'challenge_settle') {
            if (!bet) return res.status(400).json({ error: 'bet_id is required' });
            if (!latest || bet.id !== latest.id) return res.status(400).json({ error: 'Only the latest bet can be changed' });
            if (bet.status !== 'pending' && !isAdmin) return res.status(400).json({ error: 'This bet has already been settled — ask the admin to change it' });
            if (bet.verified && !isAdmin) return res.status(403).json({ error: 'Verified bets settle themselves from the real results' });
            if (body.result === 'won' && !isAdmin) return res.status(400).json({ error: 'Add the settled bet slip to mark it won — tap Settle bet' });
            const result = body.result;
            if (!['won', 'lost', 'void', 'pending'].includes(result)) return res.status(400).json({ error: 'Result must be won, lost or void' });
            if (result === 'pending' && !isAdmin) return res.status(403).json({ error: 'Only the admin can reopen a bet' });
            let actual = null;
            if (result === 'won') {
              actual = body.actual_return != null && body.actual_return !== '' ? Math.round(Number(body.actual_return)) : bet.potential_return;
              if (!Number.isFinite(actual) || actual <= bet.stake || actual > bet.stake * 1000) return res.status(400).json({ error: 'The returns must be more than the stake' });
            }
            await supabaseAdmin.from('bet_challenge_bets').update({ status: result, actual_return: actual, settled_at: result === 'pending' ? null : new Date().toISOString() }).eq('id', bet.id);
            const state = await recomputeBetChallenge(supabaseAdmin, ch);
            return res.status(200).json({ ok: true, challenge: state });
          }

          // Ticking off a photo bet's selections as they finish. Any lost = the bet
          // is lost. All won = it's won, but only with a picture of the settled
          // ("Won") slip from the betting app as proof.
          if (action === 'challenge_progress') {
            if (!bet) return res.status(400).json({ error: 'bet_id is required' });
            if (!latest || bet.id !== latest.id) return res.status(400).json({ error: 'Only the latest bet can be settled' });
            if (bet.status !== 'pending') return res.status(400).json({ error: 'This bet has already been settled' });
            if (bet.verified) return res.status(403).json({ error: 'Verified bets settle themselves from the real results' });
            const n = bet.selections_count || 1;
            const results = Array.isArray(body.results) ? body.results.slice(0, n) : [];
            while (results.length < n) results.push(null);
            if (results.some(r => r !== null && r !== 'won' && r !== 'lost')) return res.status(400).json({ error: 'Each selection is won, lost or not finished yet' });
            const upd = { selection_results: results };
            if (results.includes('lost')) {
              Object.assign(upd, { status: 'lost', actual_return: null, settled_at: new Date().toISOString() });
            } else if (results.every(r => r === 'won')) {
              if (!body.settled_image_base64 && !isAdmin) return res.status(400).json({ error: 'Add a screenshot of the settled bet showing it won' });
              let actual = body.actual_return != null && body.actual_return !== '' ? Math.round(Number(body.actual_return)) : bet.potential_return;
              if (!Number.isFinite(actual) || actual <= bet.stake || actual > bet.stake * 1000) return res.status(400).json({ error: 'The returns must be more than the stake' });
              if (body.settled_image_base64) {
                const ext = String(body.file_ext || 'jpg').replace(/[^a-z]/gi, '').toLowerCase();
                const okExt = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[ext];
                if (!okExt) return res.status(400).json({ error: 'The picture must be a JPG, PNG or WebP' });
                const buf = Buffer.from(String(body.settled_image_base64), 'base64');
                if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Picture too large (5MB max)' });
                const path = `${ch.id}/${bet.step}-settled-${Date.now()}.${ext === 'jpeg' ? 'jpg' : ext}`;
                const { error: upErr } = await supabaseAdmin.storage.from('bet-slips').upload(path, buf, { contentType: okExt, upsert: false });
                if (upErr) return res.status(500).json({ error: 'Picture upload failed', detail: upErr.message });
                upd.settled_image_url = supabaseAdmin.storage.from('bet-slips').getPublicUrl(path).data.publicUrl;
              }
              Object.assign(upd, { status: 'won', actual_return: actual, settled_at: new Date().toISOString() });
            }
            await supabaseAdmin.from('bet_challenge_bets').update(upd).eq('id', bet.id).eq('status', 'pending');
            const state = upd.status ? await recomputeBetChallenge(supabaseAdmin, ch) : ch;
            return res.status(200).json({ ok: true, status: upd.status || 'pending', challenge: state });
          }

          if (action === 'challenge_delete_bet') {
            if (!bet) return res.status(400).json({ error: 'bet_id is required' });
            if (!latest || bet.id !== latest.id) return res.status(400).json({ error: 'Only the latest bet can be removed' });
            if (bet.status !== 'pending' && !isAdmin) return res.status(400).json({ error: 'A settled bet can only be removed by the admin' });
            if (bet.verified && !isAdmin) {
              // locked once its first match kicks off (checked against the real kick-off times, in case one moved)
              const { data: kms } = await masterDb.from('matches').select('kickoff_time, status').in('id', (bet.legs || []).map(l => l.match_id));
              const started = (kms || []).some(m => m.status !== 'upcoming' || new Date(m.kickoff_time).getTime() <= Date.now())
                || (bet.locks_at && new Date(bet.locks_at).getTime() <= Date.now());
              if (started) return res.status(400).json({ error: 'This bet locked at kick-off, so it can\'t be removed now' });
            }
            await supabaseAdmin.from('bet_challenge_bets').delete().eq('id', bet.id);
            const state = await recomputeBetChallenge(supabaseAdmin, ch);
            return res.status(200).json({ ok: true, challenge: state });
          }

          if (action === 'challenge_end') {
            if (ch.status !== 'active') return res.status(400).json({ error: 'This challenge has already finished' });
            if (latest && latest.status === 'pending') return res.status(400).json({ error: 'Settle or remove the last bet first' });
            await supabaseAdmin.from('bet_challenges').update({ status: 'ended', finished_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', ch.id);
            return res.status(200).json({ ok: true });
          }

          if (action === 'challenge_delete') {
            if (!isAdmin && bets.length) return res.status(403).json({ error: 'A challenge with bets can only be deleted by the admin' });
            await supabaseAdmin.from('bet_challenges').delete().eq('id', ch.id);
            return res.status(200).json({ ok: true });
          }

          return res.status(400).json({ error: 'Unknown challenge action' });
        } catch (err) {
          console.error('challenge error:', err);
          return res.status(500).json({ error: 'Something went wrong', detail: err.message });
        }
      }

      if (action === 'upload_avatar') {
        try {
          const authHeader = req.headers.authorization;
          if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
          const token = authHeader.replace('Bearer ', '');
          const { data: { user: avUser }, error: avAuthError } = await supabaseAdmin.auth.getUser(token);
          if (avAuthError || !avUser) return res.status(401).json({ error: 'Invalid token' });

          const { image_base64, file_ext } = req.body;
          if (!image_base64) return res.status(400).json({ error: 'image_base64 is required' });

          const ext = (file_ext || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
          const path = `${avUser.id}.${ext}`;
          const buffer = Buffer.from(image_base64, 'base64');
          if (buffer.length > 5 * 1024 * 1024) {
            return res.status(400).json({ error: 'Image too large (5MB max)' });
          }

          const { error: uploadError } = await supabaseAdmin.storage
            .from('user-avatars')
            .upload(path, buffer, { contentType: `image/${ext === 'jpg' ? 'jpeg' : ext}`, upsert: true });
          if (uploadError) {
            return res.status(500).json({ error: 'Upload failed', detail: uploadError.message });
          }

          const { data: publicUrlData } = supabaseAdmin.storage.from('user-avatars').getPublicUrl(path);
          // Cache-bust with a timestamp - the path is always the same for
          // this user (their own id), so a re-upload would otherwise keep
          // showing the browser's cached old image under the same URL.
          const publicUrl = `${publicUrlData.publicUrl}?v=${Date.now()}`;

          const { error: dbError } = await supabaseAdmin
            .from('users')
            .update({ avatar_url: publicUrl, avatar_type: 'upload' })
            .eq('id', avUser.id);
          if (dbError) {
            return res.status(500).json({ error: 'Uploaded but failed to save to profile', detail: dbError.message });
          }

          return res.status(200).json({ ok: true, avatar_url: publicUrl });
        } catch (err) {
          console.error('upload_avatar error:', err);
          return res.status(500).json({ error: 'Failed to upload avatar', detail: err.message });
        }
      }

      // Reset back to the plain initials circle - the original default.
      if (action === 'remove_avatar') {
        try {
          const authHeader = req.headers.authorization;
          if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
          const token = authHeader.replace('Bearer ', '');
          const { data: { user: rmAvUser }, error: rmAvAuthError } = await supabaseAdmin.auth.getUser(token);
          if (rmAvAuthError || !rmAvUser) return res.status(401).json({ error: 'Invalid token' });

          const { error: dbError } = await supabaseAdmin
            .from('users')
            .update({ avatar_url: null, avatar_type: 'initials' })
            .eq('id', rmAvUser.id);
          if (dbError) return res.status(500).json({ error: dbError.message });

          return res.status(200).json({ ok: true });
        } catch (err) {
          console.error('remove_avatar error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Real Premier League team, used as the profile card's background -
      // validated against the actual 20 real teams already used
      // elsewhere in the app (frontend/links.js), so this can't be set
      // to something made up.
      if (action === 'set_profile_background') {
        try {
          const authHeader = req.headers.authorization;
          if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
          const token = authHeader.replace('Bearer ', '');
          const { data: { user: bgUser }, error: bgAuthError } = await supabaseAdmin.auth.getUser(token);
          if (bgAuthError || !bgUser) return res.status(401).json({ error: 'Invalid token' });

          const VALID_TEAMS = [
            'arsenal', 'aston-villa', 'bournemouth', 'brentford', 'brighton', 'burnley',
            'chelsea', 'crystal-palace', 'everton', 'fulham', 'liverpool', 'manchester-city',
            'manchester-united', 'newcastle-united', 'nottingham-forest', 'tottenham-hotspur',
            'west-ham-united', 'wolverhampton-wanderers', 'leeds-united', 'sunderland'
          ];
          const { team } = req.body;
          if (!team || (team !== 'none' && !VALID_TEAMS.includes(team))) {
            return res.status(400).json({ error: `team must be "none" or one of: ${VALID_TEAMS.join(', ')}` });
          }

          const { error: dbError } = await supabaseAdmin
            .from('users')
            .update({ profile_background: team === 'none' ? null : team })
            .eq('id', bgUser.id);
          if (dbError) return res.status(500).json({ error: dbError.message });

          return res.status(200).json({ ok: true });
        } catch (err) {
          console.error('set_profile_background error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Stock Market: sell a player from your squad. Cashes out your
      // private share of their value; a portion re-seeds the (now empty)
      // slot at the original starting value, the remainder splits across
      // your other remaining players as a private bonus_value — never
      // touches the shared stock price other owners see.
      if (action === 'stockmarket_sell') {
        try {
          if (!tournament_id || !player_id) {
            return res.status(400).json({ error: 'tournament_id and player_id are required' });
          }

          const { data: entry, error: entryError } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('*').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();

          if (entryError || !entry) return res.status(404).json({ error: 'Entry not found' });
          if (!entry.squad_locked) return res.status(400).json({ error: 'Squad not locked yet — nothing to sell' });

          const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
          const currentGW = clock ? clock.current_gameweek : null;

          if (currentGW && entry.last_transfer_gameweek && entry.last_transfer_gameweek >= currentGW) {
            return res.status(403).json({ error: 'You can only make 1 transfer per gameweek' });
          }

          // Real deadline enforcement — independent of whether admin has
          // clicked Advance Gameweek yet. Locks the moment this
          // gameweek's matches actually start, not at next kickoff.
          // test_bypass_deadline is an explicit, visible, per-tournament
          // opt-in for testing against historical data (where every real
          // "next kickoff" is already in the past) — off by default, so
          // it can never silently disable enforcement on a real tournament.
          if (currentGW) {
            const windowCheck = await isStockMarketTransferWindowOpen(masterDb, supabaseAdmin, tournament_id, currentGW);
            if (!windowCheck.open) {
              return res.status(403).json({ error: windowCheck.reason });
            }
          }

          const squad = entry.squad_players || [];
          // Captured BEFORE any mutation, as a real snapshot for the
          // optimistic-concurrency check below — squad and
          // entry.squad_players are the same array reference, so this
          // must happen before squad[sellIdx] is reassigned.
          const originalSquadSnapshot = JSON.parse(JSON.stringify(squad));
          const sellIdx = squad.findIndex(s => s.player_id === player_id);
          if (sellIdx === -1) return res.status(404).json({ error: 'That player is not in your squad' });
          if (squad[sellIdx].empty) return res.status(400).json({ error: 'That slot is already empty' });

          // Their own current value — nothing shared, this is entirely
          // theirs, from their own actions and match results so far.
          const soldValue = squad[sellIdx].value || 0;
          const soldName = squad[sellIdx].name || null;
          const positionKey = POSITION_KEY[squad[sellIdx].position] || squad[sellIdx].position;

          squad[sellIdx] = { empty: true, position: positionKey, reserved_value: soldValue };

          const newTotal = await recomputeEntryValue(supabaseAdmin, tournament_id, squad);
          // Real atomic transaction via a database function — confirmed
          // via live logs that the earlier .eq('squad_players', ...)
          // approach genuinely failed on every attempt with "invalid
          // input syntax for type json", not just concurrent ones.
          // PostgREST's .eq() filter isn't built for comparing full
          // JSONB objects this way. This uses the same proven, tested
          // pattern already validated for buy — a real row lock and
          // comparison inside the database itself.
          const { error: sellRpcError } = await supabaseAdmin.schema('stockmarket').rpc('apply_sell_atomic', {
            p_entry_id: entry.id,
            p_expected_squad: originalSquadSnapshot,
            p_new_squad: squad,
            p_new_current_value: newTotal,
            p_current_gw: currentGW
          });
          if (sellRpcError) {
            const sellRpcMessage = sellRpcError.message || '';
            if (sellRpcMessage.includes('CONCURRENCY_CONFLICT')) {
              return res.status(409).json({ error: 'Your squad changed right as this was processing — please refresh and try again.' });
            }
            if (sellRpcMessage.includes('ENTRY_NOT_FOUND')) {
              return res.status(404).json({ error: 'Entry not found' });
            }
            console.error('[SELL ATOMIC TRANSACTION FAILED]', sellRpcMessage);
            return res.status(500).json({ error: 'Failed to sell that player right now — please try again.' });
          }

          const { error: sellLogErr } = await supabaseAdmin.schema('stockmarket').from('transactions').insert({
            tournament_id, entry_id: entry.id, gameweek: currentGW, type: 'sell',
            player_id, player_name: soldName, position: positionKey, amount: soldValue
          });
          if (sellLogErr) console.error('[TRANSACTION LOG FAILED - sell]', sellLogErr.message);

          return res.status(200).json({ success: true, sold_for: soldValue });
        } catch (err) {
          console.error('stockmarket_sell error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Buy a replacement to fill an empty slot after a sale. Fee comes
      // out of the reserve first, then the rest of your own squad if the
      // reserve doesn't cover it — but the fee itself doesn't stay in your
      // economy at all. It leaves your squad entirely and spreads as a
      // tiny, visible bump across every OTHER entrant's players in the
      // tournament — a real, felt cost for upgrading, not an internal shuffle.
      if (action === 'stockmarket_buy_replacement') {
        try {
          if (!tournament_id || !player_id || !position) {
            return res.status(400).json({ error: 'tournament_id, player_id and position are required' });
          }

          const { data: entry, error: entryError } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('*').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
          if (entryError || !entry) return res.status(404).json({ error: 'Entry not found' });

          // Same real deadline enforcement as sell — independent of
          // whether admin has advanced the clock yet. Same explicit,
          // opt-in test bypass as sell — off by default.
          const { data: clockForDeadline } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
          const currentGWForDeadline = clockForDeadline ? clockForDeadline.current_gameweek : null;
          // Worked out here, enforced further down once we know which slot
          // is being filled: a free replacement for a player who left the
          // Premier League is allowed at any time (per request, Oct 2026).
          const windowCheckBuy = currentGWForDeadline
            ? await isStockMarketTransferWindowOpen(masterDb, supabaseAdmin, tournament_id, currentGWForDeadline)
            : { open: true };

          const squad = entry.squad_players || [];
          // Captured immediately, before any mutation — used as the
          // optimistic-concurrency check on the final write below.
          const originalBuySquadSnapshot = JSON.parse(JSON.stringify(squad));
          const emptyIdx = squad.findIndex(s => s.empty && s.position === position);
          if (emptyIdx === -1) {
            const squadDebug = squad.map(s => s.empty ? { empty: true, position: s.position } : { player_id: s.player_id, position: s.position });
            console.log('[NO EMPTY SLOT DEBUG]', JSON.stringify({ requestedPosition: position, squad: squadDebug }));
            return res.status(400).json({ error: `No empty ${position} slot to fill`, debug: { requestedPosition: position, squad: squadDebug } });
          }

          const alreadyOwned = squad.some(s => s.player_id === player_id);
          if (alreadyOwned) return res.status(400).json({ error: 'You already own this player' });

          if (!pack_type) return res.status(400).json({ error: 'pack_type is required' });

          const { data: config } = await supabaseAdmin
            .schema('stockmarket').from('config')
            .select('*').eq('tournament_id', tournament_id).maybeSingle();
          const slotValue = (config && config.slot_value) || 0;
          // A force-sold slot (player genuinely left the Premier League)
          // is a system-caused vacancy, not a voluntary upgrade — the
          // whole point of this mechanic is it costs the user nothing.
          const isForceSoldSlot = squad[emptyIdx].force_sold_reason === 'left_premier_league';
          const packFee = isForceSoldSlot ? 0 : packPriceFor(config, pack_type);
          if (!windowCheckBuy.open && !isForceSoldSlot) {
            return res.status(403).json({ error: windowCheckBuy.reason });
          }
          // A free replacement bought after this gameweek's matches have
          // started has his value locked until the gameweek is over -
          // otherwise someone could wait and pick a player who has already
          // scored this week. Unlocked at the gameweek rollover.
          const lockForThisGameweek = isForceSoldSlot && !windowCheckBuy.open;

          // Real enforcement, not just a frontend suggestion — the
          // replacement must match the departed player's own rarity.
          // A locked tier of null means we never rated them, so any
          // tier is fine; anything else must match exactly.
          if (isForceSoldSlot && squad[emptyIdx].force_sold_tier && pack_type !== squad[emptyIdx].force_sold_tier) {
            return res.status(400).json({ error: `This replacement must be ${squad[emptyIdx].force_sold_tier} tier — that's what the departed player was.` });
          }

          const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
          const currentGW = clock ? clock.current_gameweek : null;

          const { data: teamRows } = await masterDb.from('teams').select('id, name');
          const { data: playerRow } = await masterDb.from('players').select('id, web_name, team, element_type, status').eq('id', player_id).maybeSingle();
          if (!playerRow) return res.status(404).json({ error: 'Player not found' });
          if (playerRow.status === 'i') {
            return res.status(400).json({ error: `Can't sign ${playerRow.web_name} — currently injured.` });
          }
          const teamName = (teamRows || []).find(t => t.id === playerRow.team)?.name || '';

          const reservedValue = squad[emptyIdx].reserved_value || 0;

          // Fill the slot. Starting value = whatever was reserved from the
          // sale, minus this pack's fee.
          squad[emptyIdx] = {
            player_id,
            position,
            name: playerRow.web_name,
            team: teamName,
            value: Math.max(0, reservedValue - packFee),
            acquired_gameweek: currentGW,
            is_sub: false,
            ...(lockForThisGameweek ? { locked_this_gameweek: currentGW } : {})
          };

          // If the reserve didn't cover the fee, the shortfall comes out
          // of your own other players too.
          const shortfall = Math.max(0, packFee - reservedValue);
          if (shortfall > 0) {
            const others = squad.filter((s, i) => i !== emptyIdx && !s.empty && !s.is_sub);
            if (others.length > 0) {
              const share = Math.ceil(shortfall / others.length);
              others.forEach(o => { o.value = Math.max(0, (o.value || 0) - share); });
            }
          }

          // The fee itself leaves your squad's economy entirely and
          // spreads as a small, real bump across every OTHER entrant's
          // own players — a genuine tournament-wide cost for upgrading,
          // not an internal shuffle. Distributed pence-exact: no leak,
          // however many entrants or players it's split across.
          const { data: otherEntries } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('id, squad_players').eq('tournament_id', tournament_id).neq('user_id', user.id).eq('squad_locked', true).eq('relegated', false);

          let feeRecipients = 0;
          const otherUpdatesForRpc = [];
          if (otherEntries && otherEntries.length > 0 && packFee > 0) {
            // Flatten to one list of every player across every other
            // entrant — dividing once across this flat list (instead of
            // per-entry then per-player) is what avoids the double-floor
            // leak. Any leftover pence from the division go to the first
            // few players in the list, so the full fee always lands
            // exactly, to the penny, every single time.
            const allOtherPlayers = [];
            otherEntries.forEach(other => {
              (other.squad_players || []).filter(s => !s.empty).forEach(s => allOtherPlayers.push({ entry: other, slot: s }));
            });

            if (allOtherPlayers.length > 0) {
              const baseShare = Math.floor(packFee / allOtherPlayers.length);
              const remainder = packFee - (baseShare * allOtherPlayers.length);
              allOtherPlayers.forEach((item, i) => {
                const bump = baseShare + (i < remainder ? 1 : 0);
                item.slot.value = (item.slot.value || 0) + bump;
                item.slot.fee_bump = bump;
              });
              feeRecipients = allOtherPlayers.length;

              for (const other of otherEntries) {
                const otherSquad = other.squad_players || [];
                const otherTotal = Math.round(otherSquad.reduce((sum, s) => sum + (s.empty ? (s.reserved_value || 0) : (s.value || 0)), 0));
                otherUpdatesForRpc.push({ id: other.id, squad_players: otherSquad, current_value: otherTotal });
              }
            }
          }

          // Genuine atomic transaction — the buyer's own update and every
          // other entrant's fee-bump update all happen together, inside a
          // single real database transaction, with a row lock and the
          // same concurrency check as before built directly into it.
          // Confirmed with a real, deliberate rollback test against the
          // live database before wiring this in: if any part fails
          // partway through, everything rolls back together, including
          // whatever had already succeeded — no way to end up with the
          // fee paid out but no player received, or some entrants
          // credited and others not.
          const newTotal = await recomputeEntryValue(supabaseAdmin, tournament_id, squad);
          const { error: rpcError } = await supabaseAdmin.schema('stockmarket').rpc('apply_buy_atomic', {
            p_buyer_entry_id: entry.id,
            p_expected_squad: originalBuySquadSnapshot,
            p_new_buyer_squad: squad,
            p_new_buyer_value: newTotal,
            p_other_updates: otherUpdatesForRpc
          });
          if (rpcError) {
            const rpcMessage = rpcError.message || '';
            if (rpcMessage.includes('CONCURRENCY_CONFLICT')) {
              return res.status(409).json({ error: 'Your squad changed right as this was processing — please refresh and try again.' });
            }
            if (rpcMessage.includes('ENTRY_NOT_FOUND')) {
              return res.status(404).json({ error: 'Entry not found' });
            }
            console.error('[BUY ATOMIC TRANSACTION FAILED]', rpcMessage);
            return res.status(500).json({ error: 'Failed to buy that player right now — nothing was changed, please try again.' });
          }

          const { error: buyLogErr } = await supabaseAdmin.schema('stockmarket').from('transactions').insert({
            tournament_id, entry_id: entry.id, gameweek: currentGW, type: 'buy',
            player_id, player_name: playerRow.web_name, position, amount: -packFee,
            pack_type, shortfall, fee_recipients: feeRecipients
          });
          if (buyLogErr) console.error('[TRANSACTION LOG FAILED - buy]', buyLogErr.message);

          return res.status(200).json({ success: true, pack_fee: packFee, shortfall, fee_recipients: feeRecipients });
        } catch (err) {
          console.error('stockmarket_buy_replacement error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Stock Market: toggle sub status — pauses the 2-week auto-sell
      // clock while benched, resumes (doesn't reset) when reactivated.
      if (action === 'stockmarket_toggle_sub') {
        try {
          if (!tournament_id || !player_id || typeof is_sub !== 'boolean') {
            return res.status(400).json({ error: 'tournament_id, player_id and is_sub are required' });
          }

          const { data: entry, error: entryError } = await supabaseAdmin
            .schema('stockmarket').from('tournament_entries')
            .select('*').eq('tournament_id', tournament_id).eq('user_id', user.id).maybeSingle();
          if (entryError || !entry) return res.status(404).json({ error: 'Entry not found' });

          const squad = entry.squad_players || [];
          const idx = squad.findIndex(s => s.player_id === player_id);
          if (idx === -1) return res.status(404).json({ error: 'That player is not in your squad' });

          squad[idx].is_sub = is_sub;

          await supabaseAdmin.schema('stockmarket').from('tournament_entries')
            .update({ squad_players: squad }).eq('id', entry.id);

          return res.status(200).json({ success: true });
        } catch (err) {
          console.error('stockmarket_toggle_sub error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Real check for whether a user still needs to pick for the
      // upcoming gameweek, used by the hub's tournament cards - built
      // fresh here because no equivalent existed for Predictions/LMS
      // before (darts_get_bracket and cl_get_tournament already return
      // this for their own sports, but those two run on rounds/
      // matchdays, not the shared gameweek clock). Fantasy is
      // deliberately excluded - it doesn't have a genuine per-gameweek
      // "pick" action the way Predictions and LMS do; squads persist
      // and transfers aren't a mandatory weekly requirement.
      if (action === 'check_gameweek_pick_status') {
        try {
          const { tournament_type: pickCheckType, tournament_id: pickCheckTournamentId, gameweek: pickCheckGw } = req.body;
          const authHeader = req.headers.authorization;
          if (!authHeader) return res.status(401).json({ error: 'Authentication required' });
          const token = authHeader.replace('Bearer ', '');
          const { data: { user: pickCheckUser }, error: pickCheckAuthError } = await supabaseAdmin.auth.getUser(token);
          if (pickCheckAuthError || !pickCheckUser) return res.status(401).json({ error: 'Invalid token' });

          // Real fix here: this used to conflate "not entered at all"
          // with "entered but nothing to check" (eliminated, or no
          // fixtures yet) under one flat applicable:false - the hub
          // needs to tell those apart, since "you're entered" and
          // "you need to pick" are two separate things it shows as two
          // separate lines, not one combined message.
          if (pickCheckType === 'lms') {
            const { data: lmsEntry } = await supabaseAdmin
              .schema('lms').from('tournament_entries').select('id, is_eliminated')
              .eq('tournament_id', pickCheckTournamentId).eq('user_id', pickCheckUser.id).maybeSingle();
            if (!lmsEntry) return res.status(200).json({ entered: false });
            if (lmsEntry.is_eliminated) return res.status(200).json({ entered: true, pickApplicable: false });
            const { data: lmsPick } = await supabaseAdmin
              .schema('lms').from('picks').select('id')
              .eq('tournament_id', pickCheckTournamentId).eq('user_id', pickCheckUser.id).eq('gameweek', pickCheckGw).maybeSingle();
            return res.status(200).json({ entered: true, pickApplicable: true, hasPicked: !!lmsPick });
          }

          if (pickCheckType === 'predictions') {
            const { data: predEntry } = await supabaseAdmin
              .schema('predictions').from('tournament_entries').select('id')
              .eq('tournament_id', pickCheckTournamentId).eq('user_id', pickCheckUser.id).maybeSingle();
            if (!predEntry) return res.status(200).json({ entered: false });

            const { count: totalMatches } = await masterDb
              .from('matches').select('*', { count: 'exact', head: true }).eq('gameweek', pickCheckGw);
            if (!totalMatches) return res.status(200).json({ entered: true, pickApplicable: false });

            const { count: myPredictionsCount } = await supabaseAdmin
              .schema('predictions').from('predictions').select('*', { count: 'exact', head: true })
              .eq('user_id', pickCheckUser.id).eq('gameweek', pickCheckGw);

            return res.status(200).json({ entered: true, pickApplicable: true, hasPicked: (myPredictionsCount || 0) >= totalMatches });
          }

          return res.status(200).json({ entered: false });
        } catch (err) {
          console.error('check_gameweek_pick_status error:', err);
          return res.status(500).json({ error: err.message });
        }
      }

      // Last Man Standing: submit/change this gameweek's pick.
      if (action === 'lms_pick') {
        try {
          if (!tournament_id || !gameweek || !team) {
            return res.status(400).json({ error: 'tournament_id, gameweek and team are required' });
          }

          const { data: tournament, error: tournamentError } = await supabase
            .schema('lms').from('tournaments')
            .select('*')
            .eq('id', tournament_id)
            .single();

          if (tournamentError || !tournament) {
            return res.status(404).json({ error: 'Tournament not found' });
          }
          if (tournament.status !== 'live' && tournament.status !== 'upcoming') {
            return res.status(400).json({ error: 'This tournament is not open for picks' });
          }

          // Real bug fixed here, same class as the join action: this
          // used to hard-require status==='live', completely ignoring
          // that an 'upcoming' tournament can have picks genuinely open
          // already (confirmed real case: a tournament starting GW6
          // while the site-wide clock is still on GW5 - getLmsLockStatus
          // right below already correctly returns locked:false for
          // exactly this case, but this cruder check was rejecting the
          // request before ever reaching it).
          const lock = await getLmsLockStatus(masterDb, supabaseAdmin, tournament_id);
          if (lock.locked) {
            return res.status(403).json({ error: lock.reason || 'Picks are currently locked.', lock });
          }

          const { data: entry, error: entryError } = await supabaseAdmin
            .schema('lms').from('tournament_entries')
            .select('*')
            .eq('tournament_id', tournament_id)
            .eq('user_id', user.id)
            .maybeSingle();

          if (entryError) {
            return res.status(500).json({ error: 'Failed to check entry', details: entryError.message });
          }
          if (!entry) {
            return res.status(403).json({ error: 'Enter the tournament before making a pick' });
          }
          if (entry.is_eliminated) {
            return res.status(403).json({ error: 'You have been eliminated from this tournament' });
          }

          // A team can only ever be picked once per user in this tournament —
          // check across ALL other gameweeks (not just this one).
          const { data: reuse, error: reuseError } = await supabaseAdmin
            .schema('lms').from('picks')
            .select('gameweek')
            .eq('tournament_id', tournament_id)
            .eq('user_id', user.id)
            .eq('team', team)
            .neq('gameweek', gameweek)
            .maybeSingle();

          if (reuseError) {
            return res.status(500).json({ error: 'Failed to validate pick', details: reuseError.message });
          }
          if (reuse) {
            return res.status(400).json({ error: `You've already used ${team} in Gameweek ${reuse.gameweek}` });
          }

          // Upsert this gameweek's pick (lets the user change their mind
          // right up until the pick page locks it).
          const { data: existingPick, error: existingPickError } = await supabaseAdmin
            .schema('lms').from('picks')
            .select('id')
            .eq('tournament_id', tournament_id)
            .eq('user_id', user.id)
            .eq('gameweek', gameweek)
            .maybeSingle();

          if (existingPickError) {
            return res.status(500).json({ error: 'Failed to check existing pick', details: existingPickError.message });
          }

          let pick, pickError;
          if (existingPick) {
            ({ data: pick, error: pickError } = await supabaseAdmin
              .schema('lms').from('picks')
              .update({ team })
              .eq('id', existingPick.id)
              .select()
              .single());
          } else {
            ({ data: pick, error: pickError } = await supabaseAdmin
              .schema('lms').from('picks')
              .insert({ tournament_id, user_id: user.id, gameweek, team })
              .select()
              .single());
          }

          if (pickError) {
            if (pickError.code === '23505') {
              return res.status(400).json({ error: `You've already used ${team} this tournament` });
            }
            return res.status(400).json({ error: pickError.message });
          }

          return res.status(200).json({ success: true, pick });

        } catch (err) {
          console.error('LMS pick handler crash:', err.message);
          return res.status(500).json({ error: err.message });
        }
      }

      return res.status(400).json({ error: 'Invalid action' });

    } catch (error) {
      console.error('Tournaments POST error:', error);
      return res.status(500).json({ error: 'Internal server error', details: error.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};

// Fantasy Manager squad lock status — follows master_clock.current_gameweek
// as the ONE global pointer every tournament respects (admin-controlled,
// same clock Predictions uses). This function doesn't decide "what
// gameweek is it" — it only asks "for whichever gameweek admin has the
// clock set to, has that gameweek's deadline passed, and has it finished?"
//
// Locked once that gameweek's earliest kickoff has passed; unlocked again
// once every match in it shows finished. If admin manually moves the
// clock (forward, or back to fix a mistake), this immediately reflects
// whatever gameweek the clock now points at — nothing else to reconcile,
// since match/player data for every gameweek stays in the database either way.
async function getFantasyLockStatus(masterDb) {
  try {
    const { data: clock } = await masterDb
      .from('master_clock')
      .select('current_gameweek')
      .eq('id', 'current')
      .maybeSingle();

    if (!clock || !clock.current_gameweek) {
      return { locked: false, gameweek: null, deadline_epoch: null, reason: 'Master clock not set yet.' };
    }

    const currentGW = clock.current_gameweek;

    const { data: gwMatches } = await masterDb
      .from('matches')
      .select('status, kickoff_time')
      .eq('gameweek', currentGW);

    if (!gwMatches || gwMatches.length === 0) {
      return { locked: false, gameweek: currentGW, deadline_epoch: null, reason: null };
    }

    const earliestKickoffMs = gwMatches.reduce((min, m) => {
      const t = new Date(m.kickoff_time).getTime();
      return (min === null || t < min) ? t : min;
    }, null);

    // Same as LMS: a match being live/finished means the gameweek has
    // genuinely started, even if the real-world kickoff_time (which only
    // matters once the real season runs) hasn't passed yet.
    const anyMatchStarted = gwMatches.some(m => m.status === 'live' || m.status === 'finished');
    const deadlinePassed = anyMatchStarted || (earliestKickoffMs !== null && Date.now() >= earliestKickoffMs);
    const deadlineEpoch = earliestKickoffMs !== null ? Math.floor(earliestKickoffMs / 1000) : null;

    if (!deadlinePassed) {
      return { locked: false, gameweek: currentGW, deadline_epoch: deadlineEpoch, all_finished: false, reason: null };
    }

    const allFinished = gwMatches.every(m => m.status === 'finished');

    if (allFinished) {
      await snapshotGameweekIfNeeded(masterDb, currentGW);
    }

    // Deliberately NOT "locked: !allFinished" — squad editing stays
    // locked for the entire gameweek once it's started, regardless of
    // whether every match has finished. It only unlocks once the admin
    // actually advances the clock to a new gameweek. Unlocking as soon
    // as matches finish (even before Advance Gameweek is clicked) would
    // let someone make a transfer with full hindsight of this gameweek's
    // results while it's still nominally the current one — confirmed as
    // a real exploit window, not just a display issue.
    return {
      locked: true,
      gameweek: currentGW,
      deadline_epoch: deadlineEpoch,
      all_finished: allFinished,
      reason: allFinished
        ? 'This gameweek has finished — squad unlocks once the admin advances to the next gameweek.'
        : 'Squad is locked until every match in this gameweek has finished.'
    };
  } catch (error) {
    console.error('getFantasyLockStatus error:', error);
    // Fail open rather than locking everyone out on an unexpected error
    return { locked: false, gameweek: null, deadline_epoch: null, reason: null };
  }
}

// Last Man Standing's lock status — identical shape to getFantasyLockStatus,
// but once a gameweek's matches all finish it also works out who's out.
async function getLmsLockStatus(masterDb, supabaseAdmin, tournamentId) {
  try {
    const { data: clock } = await masterDb
      .from('master_clock')
      .select('current_gameweek')
      .eq('id', 'current')
      .maybeSingle();

    if (!clock || !clock.current_gameweek) {
      return { locked: false, gameweek: null, deadline_epoch: null, reason: 'Master clock not set yet.' };
    }

    const currentGW = clock.current_gameweek;

    // This tournament might start later than wherever the site-wide clock
    // currently sits (e.g. clock is on GW38 but this LMS tournament doesn't
    // begin until GW39) — nothing should lock or eliminate before that.
    let startGW = null;
    if (tournamentId && supabaseAdmin) {
      const { data: tournament } = await supabaseAdmin
        .schema('lms').from('tournaments')
        .select('gameweek')
        .eq('id', tournamentId)
        .maybeSingle();
      startGW = tournament ? tournament.gameweek : null;
    }

    if (startGW && currentGW < startGW) {
      return { locked: false, gameweek: startGW, deadline_epoch: null, reason: `Picks open in Gameweek ${startGW}.` };
    }

    const { data: gwMatches } = await masterDb
      .from('matches')
      .select('home_team, away_team, home_score, away_score, status, kickoff_time')
      .eq('gameweek', currentGW);

    if (!gwMatches || gwMatches.length === 0) {
      return { locked: false, gameweek: currentGW, deadline_epoch: null, reason: null };
    }

    const earliestKickoffMs = gwMatches.reduce((min, m) => {
      const t = new Date(m.kickoff_time).getTime();
      return (min === null || t < min) ? t : min;
    }, null);

    // Real kickoff time passing is the normal signal — but during
    // testing, matches get marked 'live'/'finished' directly without
    // their real kickoff_time (still weeks away for the real season)
    // ever actually passing. Either signal being true means the same
    // thing: this gameweek has genuinely started, so treat them as
    // equivalent rather than let a stale real-world timestamp block
    // eliminations that clearly should already be resolvable.
    const anyMatchStarted = gwMatches.some(m => m.status === 'live' || m.status === 'finished');
    const deadlinePassed = anyMatchStarted || (earliestKickoffMs !== null && Date.now() >= earliestKickoffMs);
    const deadlineEpoch = earliestKickoffMs !== null ? Math.floor(earliestKickoffMs / 1000) : null;

    if (!deadlinePassed) {
      return { locked: false, gameweek: currentGW, deadline_epoch: deadlineEpoch, reason: null };
    }

    const allFinished = gwMatches.every(m => m.status === 'finished');

    // Picks get resolved progressively as each match finishes — a user
    // whose team's match is done already knows their fate, same as a
    // real LMS. Round completion (declaring a winner or split pot) still
    // waits for every match, since that can't be decided safely early.
    if (tournamentId && supabaseAdmin) {
      await updateLmsPicksForGameweek(masterDb, supabaseAdmin, tournamentId, currentGW);
      if (allFinished) {
        await finalizeLmsRoundIfComplete(supabaseAdmin, tournamentId, currentGW);
      }
    }

    return {
      locked: true,
      gameweek: currentGW,
      deadline_epoch: deadlineEpoch,
      reason: allFinished
        ? 'This gameweek has finished — picks are locked.'
        : 'This gameweek has kicked off — picks are locked.'
    };
  } catch (error) {
    console.error('getLmsLockStatus error:', error);
    return { locked: false, gameweek: null, deadline_epoch: null, reason: null };
  }
}

// Once a gameweek is fully finished: anyone whose picked team didn't WIN
// (draw or loss both count as out — standard Last Man Standing rules) is
// eliminated, and anyone who didn't pick at all is eliminated too.
// Idempotent via tournaments.last_processed_gameweek so a burst of page
// loads polling lms_lock_status doesn't reprocess the same gameweek.
// Progressive — checks whichever picks CAN be resolved right now, based
// on whatever matches have actually finished, regardless of whether the
// rest of the gameweek is done. A pick for a team whose match hasn't
// happened yet stays pending (neither eliminated nor confirmed safe).
// This is what lets a user see "you're out" the moment their own team's
// result is known, instead of waiting for every other match in the
// gameweek to finish too — matches how a real LMS actually works.
// Used specifically by Manual Score Entry corrections — the normal
// progressive flow (updateLmsPicksForGameweek above) only ever examines
// currently-alive entries, which is correct for real-time play but means
// it can never revive someone if a result gets corrected after the fact
// (VAR overturns, a data error found later, etc.). This re-examines
// everyone who picked for this specific gameweek regardless of their
// current status, and can move someone either direction — only ever
// touching an elimination that happened in this exact gameweek, never
// reaching back into an earlier one.
async function recalculateLmsForGameweekCorrection(masterDb, supabaseAdmin, tournamentId, gameweek) {
  const result = { eliminated: 0, revived: 0 };
  try {
    const { data: finishedMatches } = await masterDb
      .from('matches')
      .select('home_team, away_team, home_score, away_score')
      .eq('gameweek', gameweek)
      .eq('status', 'finished');
    if (!finishedMatches || finishedMatches.length === 0) return result;

    // Three-state, same reasoning as updateLmsPicksForGameweek — needed
    // so a correction also writes the CORRECTED result onto picks.result,
    // not just the corrected elimination status.
    const decidedTeams = new Map();
    finishedMatches.forEach(m => {
      if (m.home_score === null || m.away_score === null) return;
      if (m.home_score > m.away_score) { decidedTeams.set(m.home_team, 'win'); decidedTeams.set(m.away_team, 'lose'); }
      else if (m.away_score > m.home_score) { decidedTeams.set(m.away_team, 'win'); decidedTeams.set(m.home_team, 'lose'); }
      else { decidedTeams.set(m.home_team, 'draw'); decidedTeams.set(m.away_team, 'draw'); }
    });

    const { data: picks } = await supabaseAdmin
      .schema('lms').from('picks')
      .select('user_id, team')
      .eq('tournament_id', tournamentId)
      .eq('gameweek', gameweek);
    if (!picks || picks.length === 0) return result;
    const pickByUser = new Map(picks.map(p => [p.user_id, p.team]));

    // Everyone who picked this gameweek, regardless of current status —
    // the only way to catch someone who needs reviving, not just eliminating.
    const { data: entries } = await supabaseAdmin
      .schema('lms').from('tournament_entries')
      .select('id, user_id, is_eliminated, eliminated_gameweek')
      .eq('tournament_id', tournamentId)
      .in('user_id', picks.map(p => p.user_id));

    const toEliminate = [];
    const toRevive = [];
    const resultGroups = { win: [], draw: [], lose: [] };
    let anyWonThisGameweek = false;
    const genuineLossEntries = [];
    for (const entry of (entries || [])) {
      const pickedTeam = pickByUser.get(entry.user_id);
      if (!pickedTeam || !decidedTeams.has(pickedTeam)) continue;
      const pickResult = decidedTeams.get(pickedTeam);
      resultGroups[pickResult].push(entry.user_id);
      const won = pickResult === 'win';

      if (won) {
        anyWonThisGameweek = true;
        if (entry.is_eliminated && entry.eliminated_gameweek === gameweek) {
          // Only revive if THIS gameweek is specifically what eliminated
          // them — never touch an elimination from an earlier gameweek.
          toRevive.push(entry.id);
        }
      } else if (!entry.is_eliminated) {
        genuineLossEntries.push(entry);
      }
    }
    // Real fix: same rule as the initial elimination pass - if nobody
    // who genuinely picked won this gameweek, everyone who actually
    // participated rolls back in rather than being eliminated. This
    // separate correction path (re-evaluates after a result changes)
    // never had this logic at all, confirmed as what silently
    // re-eliminated 3 genuine participants a manual fix had already
    // correctly rolled back.
    if (!anyWonThisGameweek && genuineLossEntries.length > 0) {
      console.log(`[LMS_CORRECTION] tournament=${tournamentId} gw=${gameweek}: nobody who genuinely picked won - not eliminating the ${genuineLossEntries.length} genuine participant(s).`);
    } else {
      toEliminate.push(...genuineLossEntries.map(e => e.id));
    }

    if (toEliminate.length > 0) {
      const { error } = await supabaseAdmin.schema('lms').from('tournament_entries')
        .update({ is_eliminated: true, eliminated_gameweek: gameweek }).in('id', toEliminate);
      if (!error) result.eliminated = toEliminate.length;
    }
    if (toRevive.length > 0) {
      const { error } = await supabaseAdmin.schema('lms').from('tournament_entries')
        .update({ is_eliminated: false, eliminated_gameweek: null }).in('id', toRevive);
      if (!error) result.revived = toRevive.length;
    }
    // Backfill/correct picks.result for everyone affected by this
    // correction, same reasoning as updateLmsPicksForGameweek.
    for (const [resultValue, userIds] of Object.entries(resultGroups)) {
      if (userIds.length === 0) continue;
      const { error: resultErr } = await supabaseAdmin
        .schema('lms').from('picks')
        .update({ result: resultValue })
        .eq('tournament_id', tournamentId).eq('gameweek', gameweek)
        .in('user_id', userIds);
      if (resultErr) console.error(`Failed to write corrected picks.result=${resultValue}:`, resultErr);
    }
    console.log(`[LMS_CORRECTION] tournament=${tournamentId} gw=${gameweek}: eliminated=${result.eliminated}, revived=${result.revived}`);
  } catch (error) {
    console.error('recalculateLmsForGameweekCorrection error:', error);
  }
  return result;
}

async function updateLmsPicksForGameweek(masterDb, supabaseAdmin, tournamentId, gameweek) {
  const result = { newly_eliminated: 0, newly_eliminated_no_pick: 0 };
  try {
    // Only used to resolve picks whose match has a real result — NOT used
    // to gate whether this function runs at all. Every call site already
    // guarantees the pick deadline has genuinely passed (first match of
    // the gameweek has kicked off) before calling this, whether or not
    // any match has actually finished yet — so a missed-pick elimination
    // below must not wait on finishedMatches being non-empty.
    const { data: finishedMatches, error: finishedErr } = await masterDb
      .from('matches')
      .select('home_team, away_team, home_score, away_score')
      .eq('gameweek', gameweek)
      .eq('status', 'finished');
    console.log(`[LMS_UPDATE] tournament=${tournamentId} gw=${gameweek}: finishedMatches=${finishedMatches ? finishedMatches.length : 'null'}, error=${finishedErr ? finishedErr.message : 'none'}`);

    // A draw eliminates both teams' backers — nobody "won" that pick.
    // Three-state now ('win'/'draw'/'lose') instead of a boolean, since
    // this also feeds picks.result (display/audit only — elimination
    // logic below still only cares about win vs not-win).
    const decidedTeams = new Map();
    (finishedMatches || []).forEach(m => {
      // Belt-and-braces: mark_matches_finished now refuses to flip a
      // match to 'finished' without real scores, but this guards against
      // any other path ever reaching here with one anyway — null vs null
      // must never silently resolve to "draw".
      if (m.home_score === null || m.away_score === null) return;
      if (m.home_score > m.away_score) { decidedTeams.set(m.home_team, 'win'); decidedTeams.set(m.away_team, 'lose'); }
      else if (m.away_score > m.home_score) { decidedTeams.set(m.away_team, 'win'); decidedTeams.set(m.home_team, 'lose'); }
      else { decidedTeams.set(m.home_team, 'draw'); decidedTeams.set(m.away_team, 'draw'); }
    });

    const { data: entries, error: entriesErr } = await supabaseAdmin
      .schema('lms').from('tournament_entries')
      .select('id, user_id')
      .eq('tournament_id', tournamentId)
      .eq('is_eliminated', false);
    console.log(`[LMS_UPDATE] tournament=${tournamentId} gw=${gameweek}: alive entries=${entries ? entries.length : 'null'}, error=${entriesErr ? entriesErr.message : 'none'}`);
    if (!entries || entries.length === 0) return result;

    const { data: picks, error: picksErr } = await supabaseAdmin
      .schema('lms').from('picks')
      .select('user_id, team')
      .eq('tournament_id', tournamentId)
      .eq('gameweek', gameweek);
    console.log(`[LMS_UPDATE] tournament=${tournamentId} gw=${gameweek}: picks=${picks ? picks.length : 'null'}, error=${picksErr ? picksErr.message : 'none'}`);
    const pickByUser = new Map((picks || []).map(p => [p.user_id, p.team]));

    let checkedCount = 0, skippedNotDecided = 0, survivedCount = 0;
    const idsToEliminate = [];
    const noPickUserIds = []; // missed the deadline entirely — separate from a real losing pick
    const resultGroups = { win: [], draw: [], lose: [] };
    const genuineLossEntryIds = [];
    for (const entry of entries) {
      checkedCount++;
      const pickedTeam = pickByUser.get(entry.user_id);
      if (!pickedTeam) {
        // A missed pick is always a genuine, permanent elimination -
        // never eligible for a pot share, regardless of what happens to
        // anyone else later this same week.
        idsToEliminate.push(entry.id);
        noPickUserIds.push(entry.user_id);
        continue;
      }
      const pickResult = decidedTeams.get(pickedTeam);
      if (!pickResult) { skippedNotDecided++; continue; }
      resultGroups[pickResult].push(entry.user_id);
      if (pickResult === 'win') {
        survivedCount++;
      } else {
        genuineLossEntryIds.push(entry.id);
      }
    }
    // Real fix: confirmed as a genuine, live case - if nobody who
    // actually picked won this week, everyone who genuinely
    // participated (regardless of result) rolls back in and continues
    // to the next gameweek, rather than being eliminated alongside
    // people who missed the deadline entirely and never played at all.
    // Only fires when there's a genuine loss group to roll back - if
    // literally everyone missed the pick, there's nobody left to roll
    // back to, so elimination proceeds as normal.
    if (survivedCount === 0 && genuineLossEntryIds.length > 0) {
      console.log(`[LMS_UPDATE] tournament=${tournamentId} gw=${gameweek}: nobody who genuinely picked survived - rolling back ${genuineLossEntryIds.length} genuine participant(s) rather than eliminating them alongside missed picks.`);
    } else {
      idsToEliminate.push(...genuineLossEntryIds);
    }
    // One batch update instead of one .update() call per eliminated entry.
    if (idsToEliminate.length > 0) {
      const { error } = await supabaseAdmin
        .schema('lms').from('tournament_entries')
        .update({ is_eliminated: true, eliminated_gameweek: gameweek })
        .in('id', idsToEliminate);
      if (!error) { result.newly_eliminated = idsToEliminate.length; result.newly_eliminated_no_pick = noPickUserIds.length; }
      else console.error(`Failed to eliminate entries:`, error);
    }
    // Placeholder pick row for anyone eliminated by missing the deadline —
    // picks.team is NOT NULL so a real pick row can't be left absent;
    // this also gives a genuine audit trail distinguishing "never picked"
    // from "picked and lost" when reading the table directly, same
    // reasoning as backfilling picks.result below.
    if (noPickUserIds.length > 0) {
      const { error: noPickErr } = await supabaseAdmin
        .schema('lms').from('picks')
        .insert(noPickUserIds.map(user_id => ({
          tournament_id: tournamentId, user_id, gameweek, team: 'NO_PICK', result: 'missed'
        })));
      if (noPickErr) console.error(`Failed to insert NO_PICK placeholder rows:`, noPickErr);
    }
    // Write the real result onto each pick row — was previously left
    // permanently at its 'pending' default, misleading anyone reading
    // the table directly. Purely additive: nothing currently reads this
    // column, so backfilling it can't change any existing behavior.
    for (const [resultValue, userIds] of Object.entries(resultGroups)) {
      if (userIds.length === 0) continue;
      const { error: resultErr } = await supabaseAdmin
        .schema('lms').from('picks')
        .update({ result: resultValue })
        .eq('tournament_id', tournamentId).eq('gameweek', gameweek)
        .in('user_id', userIds);
      if (resultErr) console.error(`Failed to write picks.result=${resultValue}:`, resultErr);
    }
    console.log(`[LMS_UPDATE] tournament=${tournamentId} gw=${gameweek}: checked=${checkedCount}, noPick=${noPickUserIds.length}, skippedNotDecided=${skippedNotDecided}, survived=${survivedCount}, eliminated=${result.newly_eliminated}`);
    if (result.newly_eliminated > 0) {
      const realLosses = result.newly_eliminated - result.newly_eliminated_no_pick;
      await logPlatformEvent(supabaseAdmin, {
        tournament_type: 'lms', tournament_id: tournamentId, gameweek, event_type: 'eliminations',
        message: `GW${gameweek}: ${result.newly_eliminated} eliminated (${realLosses} lost their pick, ${result.newly_eliminated_no_pick} missed the deadline entirely). ${survivedCount} survived this round.`,
        details: { survived: survivedCount, real_losses: realLosses, missed_deadline: result.newly_eliminated_no_pick }
      });
    }
  } catch (error) {
    console.error('updateLmsPicksForGameweek error:', error);
  }
  return result;
}

// ---- Last Man Standing restart (no clear winner) ----
async function lmsWasInTournament(supabaseAdmin, tournamentId, userId) {
  const { data } = await supabaseAdmin
    .schema('lms').from('tournament_entries')
    .select('id').eq('tournament_id', tournamentId).eq('user_id', userId).maybeSingle();
  return !!data;
}

// A restart's pot: what carried over, plus rejoin_fee for each player who
// was in the tournament it restarts, plus entry_fee for each new player.
async function lmsPotFor(supabaseAdmin, t) {
  const { data: entries } = await supabaseAdmin
    .schema('lms').from('tournament_entries').select('user_id').eq('tournament_id', t.id);
  const all = entries || [];
  if (!t.restart_of) return all.length * (t.entry_fee || 0);
  const { data: before } = await supabaseAdmin
    .schema('lms').from('tournament_entries').select('user_id').eq('tournament_id', t.restart_of);
  const wasIn = new Set((before || []).map(e => e.user_id));
  const rejoined = all.filter(e => wasIn.has(e.user_id)).length;
  return (t.carry_pot || 0) + rejoined * (t.rejoin_fee ?? t.entry_fee ?? 0) + (all.length - rejoined) * (t.entry_fee || 0);
}

// Ends the tournament with no winner and opens a new one for next
// gameweek: everyone who was in rejoins at the old entry fee, new players
// pay double, and the pot carries over. Runs once - finalize's claim.
async function restartLmsTournament(supabaseAdmin, t, gameweek, prizePool) {
  try {
    const { data: existing } = await supabaseAdmin
      .schema('lms').from('tournaments').select('id').eq('restart_of', t.id).limit(1);
    if (existing && existing.length) return;

    await supabaseAdmin.schema('lms').from('tournament_entries')
      .update({ is_eliminated: true, eliminated_gameweek: gameweek })
      .eq('tournament_id', t.id).eq('is_eliminated', false);
    await supabaseAdmin.schema('lms').from('tournaments')
      .update({ status: 'finished' }).eq('id', t.id);

    const nextGw = gameweek + 1;
    const masterDb = createClient(process.env.MASTER_SUPABASE_URL, process.env.MASTER_SUPABASE_SERVICE_KEY);
    const { data: nextMatches } = await masterDb.from('matches').select('kickoff_time').eq('gameweek', nextGw);
    const firstKick = (nextMatches || []).map(m => new Date(m.kickoff_time).getTime()).filter(n => !isNaN(n)).sort((a, b) => a - b)[0];
    // Entries close 10 minutes before the first kick-off, as for a new LMS.
    const closesAt = new Date(firstKick ? firstKick - 10 * 60 * 1000 : Date.now() + 2 * 24 * 60 * 60 * 1000);
    const dueDate = new Date(closesAt.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const rejoinFee = t.rejoin_fee ?? t.entry_fee ?? 0;
    const newFee = t.restart_of ? (t.entry_fee || 0) : (t.entry_fee || 0) * 2;

    const { data: created, error: createErr } = await supabaseAdmin
      .schema('lms').from('tournaments')
      .insert({
        name: `Last Man Standing GW${nextGw} Restart`,
        status: 'upcoming',
        gameweek: nextGw,
        end_gameweek: t.end_gameweek || 38,
        closes_at: closesAt.toISOString(),
        payment_due_date: dueDate,
        entry_fee: newFee,
        rejoin_fee: rejoinFee,
        carry_pot: prizePool,
        prize_pool: prizePool,
        top_prize: 0,
        max_entries: t.max_entries || 100,
        current_entries: 0,
        restart_of: t.id
      })
      .select('id').single();
    if (createErr) { console.error('restartLmsTournament create error:', createErr); return; }

    await logPlatformEvent(supabaseAdmin, {
      tournament_type: 'lms', tournament_id: t.id, gameweek, event_type: 'tournament_finished',
      message: `LMS GW${gameweek}: no clear winner - everyone still in went out. The £${(prizePool / 100).toFixed(2)} pot carries over to a restart from GW${nextGw}.`,
      details: { prize_pool: prizePool, restart_id: created && created.id }
    });
  } catch (error) {
    console.error('restartLmsTournament error:', error);
  }
}

// Round completion — genuinely does need the whole gameweek finished,
// unlike individual pick resolution above: declaring a winner (or a
// split pot) prematurely, before every pick's fate is actually known,
// could crown someone before a still-pending match rules them out too.
// Eliminations themselves have already been applied progressively by the
// function above by the time this runs — this only ever checks how many
// survivors are left and finalizes the tournament if appropriate.
async function finalizeLmsRoundIfComplete(supabaseAdmin, tournamentId, gameweek) {
  try {
    // Same atomic-claim pattern as before — only one concurrent request
    // can actually process a given gameweek's round completion.
    const { data: claimed, error: claimError } = await supabaseAdmin
      .schema('lms').from('tournaments')
      .update({ last_processed_gameweek: gameweek })
      .eq('id', tournamentId)
      .neq('status', 'finished')
      .or(`last_processed_gameweek.is.null,last_processed_gameweek.lt.${gameweek}`)
      .select('*')
      .maybeSingle();

    if (claimError) {
      console.error('finalizeLmsRoundIfComplete claim error:', claimError);
      return;
    }
    if (!claimed) return; // already claimed, or tournament already finished

    const { count: entryCount, error: countError } = await supabaseAdmin
      .schema('lms').from('tournament_entries')
      .select('id', { count: 'exact', head: true })
      .eq('tournament_id', tournamentId);
    if (countError) console.error('finalizeLmsRoundIfComplete entry count error:', countError);

    const prizePool = claimed.restart_of ? await lmsPotFor(supabaseAdmin, claimed) : (claimed.entry_fee || 0) * (entryCount || 0);

    const { data: survivors, error: survivorsErr } = await supabaseAdmin
      .schema('lms').from('tournament_entries')
      .select('id, user_id')
      .eq('tournament_id', tournamentId)
      .eq('is_eliminated', false);
    if (survivorsErr) { console.error('finalizeLmsRoundIfComplete survivors error:', survivorsErr); return; }

    // No clear winner: everyone still in lost or drew their pick this
    // gameweek (they are kept in by updateLmsPicksForGameweek), or
    // everyone went out. The rule: nobody wins, the pot carries over, and
    // it starts again next gameweek - everyone who was in can rejoin.
    let noWinner = !survivors || survivors.length === 0;
    if (!noWinner) {
      const { data: gwPicks } = await supabaseAdmin
        .schema('lms').from('picks')
        .select('user_id, result')
        .eq('tournament_id', tournamentId)
        .eq('gameweek', gameweek);
      const resultByUser = new Map((gwPicks || []).map(p => [p.user_id, p.result]));
      noWinner = survivors.every(s => resultByUser.get(s.user_id) === 'lose' || resultByUser.get(s.user_id) === 'draw');
    }
    if (noWinner) {
      await restartLmsTournament(supabaseAdmin, claimed, gameweek, prizePool);
      return;
    }

    if (survivors && survivors.length === 1) {
      const { error: payoutError } = await supabaseAdmin
        .schema('lms').from('tournament_entries')
        .update({ prize_awarded: prizePool })
        .eq('id', survivors[0].id);
      if (payoutError) console.error(`Failed to award winner ${survivors[0].id}:`, payoutError);

      const { error: finishError } = await supabaseAdmin
        .schema('lms').from('tournaments')
        .update({ status: 'finished' })
        .eq('id', tournamentId);
      if (finishError) console.error(`Failed to mark tournament ${tournamentId} finished:`, finishError);

      await logPlatformEvent(supabaseAdmin, {
        tournament_type: 'lms', tournament_id: tournamentId, gameweek, event_type: 'tournament_finished',
        message: `LMS finished GW${gameweek} — last person standing wins the full pot of £${(prizePool / 100).toFixed(2)}.`,
        details: { prize_pool: prizePool, winner_entry_id: survivors[0].id }
      });

    } else if (survivors && survivors.length === 0) {
      // Everyone went out — split the pot among whoever was eliminated
      // specifically THIS gameweek (not everyone ever eliminated), same
      // as the original rule, just identified by eliminated_gameweek
      // instead of a snapshot taken before processing started, since
      // eliminations now happen progressively rather than all at once.
      const { data: eliminatedThisRound } = await supabaseAdmin
        .schema('lms').from('tournament_entries')
        .select('id')
        .eq('tournament_id', tournamentId)
        .eq('eliminated_gameweek', gameweek);

      const pool = eliminatedThisRound || [];
      const share = pool.length > 0 ? Math.floor(prizePool / pool.length) : 0;
      for (const entry of pool) {
        const { error: splitError } = await supabaseAdmin
          .schema('lms').from('tournament_entries')
          .update({ prize_awarded: share })
          .eq('id', entry.id);
        if (splitError) console.error(`Failed to award split-pot share to entry ${entry.id}:`, splitError);
      }

      const { error: finishError } = await supabaseAdmin
        .schema('lms').from('tournaments')
        .update({ status: 'finished' })
        .eq('id', tournamentId);
      if (finishError) console.error(`Failed to mark tournament ${tournamentId} finished:`, finishError);

      await logPlatformEvent(supabaseAdmin, {
        tournament_type: 'lms', tournament_id: tournamentId, gameweek, event_type: 'tournament_finished',
        message: `LMS finished GW${gameweek} — everyone still in was eliminated the same round, so the £${(prizePool / 100).toFixed(2)} pot was split ${pool.length} ways (£${(share / 100).toFixed(2)} each).`,
        details: { prize_pool: prizePool, split_between: pool.length, share_each: share, entry_ids: pool.map(p => p.id) }
      });
    }
    // Otherwise more than one survivor remains — tournament continues.

  } catch (error) {
    console.error('finalizeLmsRoundIfComplete error:', error);
  }
}

async function snapshotGameweekIfNeeded(masterDb, gameweek) {
  try {
    const { count } = await masterDb
      .from('player_gameweek_history')
      .select('id', { count: 'exact', head: true })
      .eq('gameweek', gameweek);

    if (count && count > 0) return; // already snapshotted

    const { data: players } = await masterDb
      .from('players')
      .select('id, event_points');

    if (!players || players.length === 0) return;

    const rows = players.map(p => ({
      player_id: p.id,
      gameweek: gameweek,
      event_points: p.event_points || 0
    }));

    const CHUNK = 200;
    for (let i = 0; i < rows.length; i += CHUNK) {
      await masterDb
        .from('player_gameweek_history')
        .upsert(rows.slice(i, i + CHUNK), { onConflict: 'player_id,gameweek' });
    }

    console.log(`Snapshotted GW${gameweek} for ${rows.length} players`);
  } catch (error) {
    console.error('snapshotGameweekIfNeeded error:', error);
  }
}

// ============================================================
// STOCK MARKET
// ============================================================

function elementTypeToPosition(elementType) {
  return { 1: 'Goalkeeper', 2: 'Defender', 3: 'Midfielder', 4: 'Forward' }[elementType] || null;
}

// Draft phase: open until tournament.closes_at, then the market initializes
// exactly once (locking every entry's squad forever — Stock Market squads
// are drafted once for the whole tournament, no weekly changes) and the
// tournament flips to 'live'. After that, per-gameweek price processing
// takes over, gated on the same gameweek all-finished pattern as
// LMS/Fantasy, with the same atomic-claim race-condition fix.
async function getStockMarketLockStatus(masterDb, supabaseAdmin, tournamentId) {
  const debug = [];
  try {
    const { data: tournament, error: tErr } = await supabaseAdmin
      .schema('stockmarket').from('tournaments')
      .select('id, status, closes_at, end_gameweek, gameweek, last_processed_gameweek')
      .eq('id', tournamentId)
      .maybeSingle();

    debug.push(`tournament fetch: ${tErr ? 'ERROR ' + tErr.message : JSON.stringify(tournament)}`);

    if (!tournament) {
      debug.push('BLOCKED: tournament not found');
      console.log('[SM DEBUG]', debug.join(' | '));
      return { locked: false, drafting: false, reason: 'Tournament not found.', debug };
    }

    if (tournament.status === 'finished') {
      debug.push('BLOCKED: tournament status is finished');
      console.log('[SM DEBUG]', debug.join(' | '));
      return { locked: true, drafting: false, marketLive: false, finished: true, reason: 'This market has closed.', debug };
    }

    if (tournament.status !== 'live') {
      const deadlinePassed = tournament.closes_at && Date.now() >= new Date(tournament.closes_at).getTime();
      debug.push(`status=${tournament.status}, closes_at=${tournament.closes_at}, now=${new Date().toISOString()}, deadlinePassed=${deadlinePassed}`);
      if (!deadlinePassed) {
        debug.push('BLOCKED: still drafting, deadline not passed');
        console.log('[SM DEBUG]', debug.join(' | '));
        return { locked: false, drafting: true, marketLive: false, closes_at: tournament.closes_at, reason: null, debug };
      }
      debug.push('Deadline passed — initializing market now');
      console.log('[SM DEBUG]', debug.join(' | '));
      await initializeStockMarket(supabaseAdmin, masterDb, tournamentId);
      return { locked: true, drafting: false, marketLive: true, reason: 'Draft closed — the market is now live.', debug };
    }

    // Market is live — check whether this gameweek's matches have all
    // finished, and if so (and not already processed), run price processing.
    const { data: clock, error: clockErr } = await masterDb
      .from('master_clock')
      .select('current_gameweek')
      .eq('id', 'current')
      .maybeSingle();

    debug.push(`clock fetch: ${clockErr ? 'ERROR ' + clockErr.message : JSON.stringify(clock)}`);

    if (!clock || !clock.current_gameweek) {
      debug.push('BLOCKED: master clock not set');
      console.log('[SM DEBUG]', debug.join(' | '));
      return { locked: false, drafting: false, marketLive: true, gameweek: null, reason: 'Master clock not set yet.', debug };
    }

    const currentGW = Number(clock.current_gameweek);
    debug.push(`currentGW=${currentGW} (type ${typeof clock.current_gameweek} raw, coerced to Number), tournament.gameweek=${tournament.gameweek} (type ${typeof tournament.gameweek})`);

    if (tournament.gameweek && currentGW < Number(tournament.gameweek)) {
      debug.push(`BLOCKED: currentGW ${currentGW} < tournament start ${tournament.gameweek}`);
      console.log('[SM DEBUG]', debug.join(' | '));
      return { locked: false, drafting: false, marketLive: true, gameweek: tournament.gameweek, reason: `Market starts processing from Gameweek ${tournament.gameweek}.`, debug };
    }

    // Pair everyone up as soon as the gameweek begins — well before
    // results come in, so a user can see who they're facing this week
    // immediately, not just after the numbers already moved.
    await ensureMatchupsForGameweek(supabaseAdmin, tournamentId, currentGW);

    const { data: gwMatches, error: matchErr } = await masterDb
      .from('matches')
      .select('status, kickoff_time')
      .eq('gameweek', currentGW);

    debug.push(`matches fetch for gameweek=${currentGW}: ${matchErr ? 'ERROR ' + matchErr.message : `${(gwMatches || []).length} rows, statuses: ${(gwMatches || []).map(m => m.status).join(',')}`}`);

    const allFinished = gwMatches && gwMatches.length > 0 && gwMatches.every(m => m.status === 'finished');
    debug.push(`allFinished=${allFinished}`);

    if (allFinished) {
      // Settlement must run BEFORE relegation, not after — a real bug,
      // confirmed live: the old order ranked people for relegation using
      // their value from BEFORE this gameweek's real matches were even
      // credited, then excluded anyone cut from ever having that same
      // gameweek's real performance calculated at all. Exactly like
      // relegating a team before their final match is played. The
      // original intent (don't let a relegated entry show up in FUTURE
      // gameweeks' processing) was correct — but excluding them from
      // their OWN current gameweek's settlement was the actual mistake.
      debug.push(`last_processed_gameweek BEFORE claim attempt = ${tournament.last_processed_gameweek}`);
      console.log('[SM DEBUG]', debug.join(' | '));
      const processResult = await processHeadToHeadGameweek(supabaseAdmin, masterDb, tournamentId, currentGW);
      debug.push(`processStockMarketGameweek returned: ${JSON.stringify(processResult)}`);
      console.log('[SM DEBUG post-process]', debug.join(' | '));
      await applyDueStages(supabaseAdmin, tournamentId, currentGW);
      await checkAndFinishStockMarketTournament(supabaseAdmin, tournamentId, currentGW);
    } else {
      console.log('[SM DEBUG]', debug.join(' | '));
    }

    return { locked: false, drafting: false, marketLive: true, gameweek: currentGW, processed: allFinished, debug };
  } catch (error) {
    debug.push(`EXCEPTION: ${error.message}`);
    console.error('[SM DEBUG EXCEPTION]', debug.join(' | '), error);
    return { locked: false, drafting: false, marketLive: false, reason: null, debug, error: error.message };
  }
}

// Runs exactly once when the draft window closes. Builds the shared player
// market from every entrant's squad, sets everyone's starting value equal
// (6 slots x slotValue, regardless of which players they picked), and
// permanently locks every squad.
async function initializeStockMarket(supabaseAdmin, masterDb, tournamentId) {
  try {
    // Atomic claim, not a check-then-act read — confirmed as a real gap
    // otherwise: two near-simultaneous calls (e.g. two overlapping cron
    // triggers right as the deadline passes) could both read status as
    // still 'upcoming' before either had written 'live', and both would
    // proceed to initialize. The UPDATE itself is the claim here: only
    // one call can ever have this succeed, since the WHERE clause
    // requires status still be 'upcoming' at the moment it runs. Safe to
    // flip status this early — confirmed the transfer-window check
    // depends entirely on real match data, not this field, and buy/sell
    // is separately gated by squad_locked, set per-entry further below
    // in this same function, unaffected by this earlier status flip.
    const { data: claimedRows, error: claimErr } = await supabaseAdmin
      .schema('stockmarket').from('tournaments')
      .update({ status: 'live' })
      .eq('id', tournamentId)
      .eq('status', 'upcoming')
      .select('id, entry_fee, gameweek');

    if (claimErr) { console.error('initializeStockMarket claim error:', claimErr.message); return; }
    if (!claimedRows || claimedRows.length === 0) {
      return; // already initialized (or being initialized right now) by another call, or doesn't exist
    }
    const tournament = claimedRows[0];

    const { data: entries, error: entriesError } = await supabaseAdmin
      .schema('stockmarket').from('tournament_entries')
      .select('id, user_id, squad_players')
      .eq('tournament_id', tournamentId)
      .not('squad_players', 'is', null);

    if (entriesError || !entries || entries.length === 0) {
      // Status is already 'live' from the claim above — nothing more to do.
      return;
    }

    const totalPot = (tournament.entry_fee || 0) * entries.length;
    const slotValue = Math.floor((tournament.entry_fee || 0) / 6); // per-player baseline, same for everyone regardless of who else drafted them

    await supabaseAdmin.schema('stockmarket').from('config')
      .upsert({ tournament_id: tournamentId, slot_value: slotValue }, { onConflict: 'tournament_id' });

    const startingValue = 6 * slotValue;
    for (const entry of entries) {
      const stampedSquad = (entry.squad_players || []).map(p => ({
        ...p,
        acquired_gameweek: tournament.gameweek,
        is_sub: p.is_sub || false,
        value: slotValue // each player's own independent value — nothing shared
      }));
      await supabaseAdmin.schema('stockmarket').from('tournament_entries')
        .update({
          squad_locked: true,
          squad_players: stampedSquad,
          start_value: startingValue,
          current_value: startingValue,
          last_week_value: startingValue
        })
        .eq('id', entry.id);
    }

    // status was already set to 'live' by the atomic claim above.
    await supabaseAdmin.schema('stockmarket').from('tournaments')
      .update({ current_entries: entries.length })
      .eq('id', tournamentId);

    // Backfill player_market from the real, final drafted squads —
    // confirmed as a genuine gap: ownership_count was previously only
    // ever populated lazily from later transfers, meaning the ownership
    // cap gave zero protection during the initial draft itself (every
    // user drafted in parallel against an empty table). This makes the
    // real ownership counts accurate from the moment the market goes
    // live, so the cap genuinely applies to every transfer from here on.
    try {
      const ownershipCounts = {};
      const playerMeta = {};
      entries.forEach(entry => {
        (entry.squad_players || []).forEach(p => {
          if (p.empty || !p.player_id) return;
          ownershipCounts[p.player_id] = (ownershipCounts[p.player_id] || 0) + 1;
          if (!playerMeta[p.player_id]) playerMeta[p.player_id] = { name: p.name, position: p.position, team: p.team };
        });
      });

      const { data: existingMarketRows } = await supabaseAdmin
        .schema('stockmarket').from('player_market')
        .select('player_id').eq('tournament_id', tournamentId);
      const existingIds = new Set((existingMarketRows || []).map(r => r.player_id));

      const positionLabel = { gk: 'Goalkeeper', def: 'Defender', mid: 'Midfielder', fwd: 'Forward' };
      for (const [playerIdStr, count] of Object.entries(ownershipCounts)) {
        const playerId = Number(playerIdStr);
        const meta = playerMeta[playerId] || {};
        if (existingIds.has(playerId)) {
          await supabaseAdmin.schema('stockmarket').from('player_market')
            .update({ ownership_count: count })
            .eq('tournament_id', tournamentId).eq('player_id', playerId);
        } else {
          await supabaseAdmin.schema('stockmarket').from('player_market').insert({
            tournament_id: tournamentId, player_id: playerId, name: meta.name || '',
            position: positionLabel[meta.position] || '', team: meta.team || '',
            ownership_count: count, current_value: slotValue * count, last_week_value: slotValue * count
          });
        }
      }

      // Informational only — never blocks or rejects an already-committed
      // squad, since that would be a disruptive, confusing thing to do
      // to a user after the fact for something the system itself didn't
      // enforce at draft time. Just real visibility for the admin.
      const divisor = 4; // matches the default in getMaxCopiesAllowed
      const realMaxCopies = Math.max(1, Math.floor(entries.length / divisor));
      const overConcentrated = Object.entries(ownershipCounts).filter(([, count]) => count > realMaxCopies);
      if (overConcentrated.length > 0) {
        const summary = overConcentrated.map(([pid, count]) => `${playerMeta[pid]?.name || pid} (${count}/${entries.length})`).join(', ');
        await logPlatformEvent(supabaseAdmin, {
          tournament_type: 'stockmarket', tournament_id: tournamentId, gameweek: tournament.gameweek, event_type: 'ownership_concentration', severity: 'warning',
          message: `Draft closed with ${overConcentrated.length} player(s) more concentrated than the normal cap (${realMaxCopies}) would allow — nothing enforced this during the parallel draft: ${summary}`,
          details: { over_concentrated: overConcentrated, max_copies: realMaxCopies }
        });
      }
    } catch (backfillErr) {
      console.error('[player_market backfill error]', backfillErr.message);
    }

    console.log(`Stock Market ${tournamentId} initialized: ${entries.length} entrants, slot value ${slotValue}p each, head-to-head model`);
  } catch (error) {
    console.error('initializeStockMarket error:', error);
  }
}

// Two-tier redistribution: match_share_pct of a delta is drawn from/given
// to other selected players in the SAME real match (concentrated, visible
// swings); the remainder spreads thin across the whole market (so a player
// with no match-mates still gets a real move, just less diluted since it's
// spread across everyone rather than trapped with no one to trade against).
function redistributeTwoTier(prices, targetPid, delta, totalPot, matchSharePct, sameMatchPids) {
  if (!delta) return;
  const target = prices[targetPid];
  if (!target) return;

  target.current_value = Math.round((target.current_value || 0) + delta);

  const matchPeers = sameMatchPids.filter(pid => pid !== targetPid && prices[pid]);
  const allOtherPids = Object.keys(prices).filter(pid => pid !== targetPid);
  if (allOtherPids.length === 0) return;

  if (matchPeers.length > 0) {
    const matchDelta = delta * matchSharePct;
    const globalDelta = delta * (1 - matchSharePct);

    const matchShare = matchDelta / matchPeers.length;
    matchPeers.forEach(pid => { prices[pid].current_value = Math.round((prices[pid].current_value || 0) - matchShare); });

    const globalOthers = allOtherPids.filter(pid => !matchPeers.includes(pid));
    if (globalOthers.length > 0) {
      const globalShare = globalDelta / globalOthers.length;
      globalOthers.forEach(pid => { prices[pid].current_value = Math.round((prices[pid].current_value || 0) - globalShare); });
    } else {
      const extraShare = globalDelta / matchPeers.length;
      matchPeers.forEach(pid => { prices[pid].current_value = Math.round((prices[pid].current_value || 0) - extraShare); });
    }
  } else {
    // No one else selected from this player's match — the whole delta
    // draws from the thin global pool, so this player keeps almost all of it.
    const share = delta / allOtherPids.length;
    allOtherPids.forEach(pid => { prices[pid].current_value = Math.round((prices[pid].current_value || 0) - share); });
  }

  // Floor at £0
  Object.keys(prices).forEach(pid => {
    if ((prices[pid].current_value || 0) < 0) prices[pid].current_value = 0;
  });

  // Rebalance to guard against rounding drift — total must stay exact
  const totalAfter = Object.values(prices).reduce((s, p) => s + (p.current_value || 0), 0);
  if (totalAfter > 0 && Math.abs(totalAfter - totalPot) > 1) {
    const factor = totalPot / totalAfter;
    Object.keys(prices).forEach(pid => {
      prices[pid].current_value = Math.round((prices[pid].current_value || 0) * factor);
    });
  }
}

// Rarity is driven by players.rank_tier (GOLD/SILVER/BRONZE), not price.
// rank_tier is computed from real minutes/points within each position,
// split into even thirds, with promoted-club players (no FPL PL history
// to judge by) spread evenly throughout rather than clustered — see
// fetchRarityPool below. Confirmed against real data this session: price
// bands left several buckets (GK/DEF/FWD Bronze) with only a handful of
// genuine candidates, some completely empty; rank-based thirds instead
// guarantee an even, healthy pool size in every single bucket.

// How many of each rarity/position slot a STARTER pack offers. Rebalanced
// from the original price-era matrix: Gold previously had zero GK slots,
// meaning a Gold-tier keeper was literally impossible to draft — the real
// squad-confirmation code requires exactly 1 GK, and none of the 3 GK
// candidates ever came from Gold. Bronze was also trimmed from over half
// the pack down to about a third, since real users skip weak filler
// cards regardless of how many are shown — more of the pack now goes to
// tiers people actually want to choose between. Same 20 total candidates
// and same per-position totals as before, just reshuffled across tiers.
const STARTER_PACK_MATRIX = {
  Bronze: { gk: 2, def: 2, mid: 2, fwd: 1 },
  Silver: { gk: 1, def: 3, mid: 3, fwd: 2 },
  Gold: { gk: 1, def: 1, mid: 1, fwd: 1 }
};

// Public-facing pages (leaderboard, opponent view, player history) show
// this instead of raw email addresses — data protection. Admin-only
// exports still use real email, since that's needed to actually pay
// people.
function pickDisplayName(u) {
  if (!u) return 'Player';
  return u.display_name || u.username || 'Player';
}

// ================= Bet Challenges helpers =================
// Odds as people type them: 5/4, 11-10, Evens / Evs, or decimal 2.25.
function parseBetOdds(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  if (s === 'evens' || s === 'evs' || s === 'even' || s === '1/1') return { text: 'Evens', decimal: 2 };
  const f = s.match(/^(\d+(?:\.\d+)?)[\/-](\d+(?:\.\d+)?)$/);
  if (f) {
    const a = Number(f[1]), b = Number(f[2]);
    if (!(a > 0 && b > 0)) return null;
    const d = Math.round((1 + a / b) * 1000) / 1000;
    return d > 1 && d <= 1001 ? { text: `${f[1]}/${f[2]}`, decimal: d } : null;
  }
  if (/^\d+(\.\d+)?$/.test(s)) {
    const d = Number(s);
    return d > 1 && d <= 1001 ? { text: String(d), decimal: Math.round(d * 1000) / 1000 } : null;
  }
  return null;
}

// Works the running amount and the result out again from the bets, in order:
// a win rolls its returns into the next bet, a void changes nothing, the first
// loss ends it, and reaching the target wins it.
async function recomputeBetChallenge(db, ch) {
  const { data: bets } = await db.from('bet_challenge_bets').select('step, status, stake, potential_return, actual_return').eq('challenge_id', ch.id).order('step', { ascending: true });
  let current = ch.start_amount, status = 'active', pending = false;
  for (const b of bets || []) {
    if (b.status === 'pending') { pending = true; break; }
    if (b.status === 'lost') { status = 'lost'; current = 0; break; }
    if (b.status === 'won') current = b.actual_return || b.potential_return;
  }
  if (status === 'active' && !pending && current >= ch.target_amount) status = 'won';
  if (status === 'active' && ch.status === 'ended') status = 'ended';
  const now = new Date().toISOString();
  const upd = { current_amount: current, status, updated_at: now, finished_at: status === 'active' ? null : (ch.finished_at || now) };
  await db.from('bet_challenges').update(upd).eq('id', ch.id);
  return { ...ch, ...upd };
}

// ================= Verified Premier League bets =================
// A "verified" bet is built from lists (match, bet type, pick) instead of
// typed text, so the page can settle it itself from the real results:
// match bets from the final score, player bets from that gameweek's player
// stats. The poster can't mark it won or lost; only the admin can override.
// Odds still come from the poster's bookie (we have no odds feed), one price
// per leg so a void leg can drop out of an accumulator like it would at a bookie.
const VBET_MARKETS = ['result', 'double_chance', 'btts', 'total_goals', 'correct_score', 'win_to_nil', 'clean_sheet', 'player_score', 'player_assist', 'player_card', 'gk_saves'];
const VBET_PLAYER_MARKETS = ['player_score', 'player_assist', 'player_card', 'gk_saves'];
const VBET_GOAL_LINES = [0.5, 1.5, 2.5, 3.5, 4.5, 5.5];
const VBET_SAVE_LINES = [0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5];
const VBET_MAX_LEGS = 4;          // same cap as photo bets: up to 4 selections
const VBET_VOID_AFTER_MS = 72 * 3600 * 1000;      // a match never finished (postponed / abandoned)
const VBET_STATS_SETTLE_MS = 150 * 60 * 1000;     // player stats count once synced 2h30 after kick-off

// Checks one leg the poster picked and writes its wording. Returns { leg } or { error }.
function vbetBuildLeg(raw, match, teamIdByName, playerById, doubleGwTeams) {
  if (!match) return { error: 'That match is no longer available' };
  const ko = new Date(match.kickoff_time).getTime();
  if (match.status !== 'upcoming' || !(ko > Date.now() + 60 * 1000)) return { error: `${match.home_team} v ${match.away_team} has already kicked off` };
  const market = String(raw.market || '');
  if (!VBET_MARKETS.includes(market)) return { error: 'Pick a bet type' };
  const odds = parseBetOdds(raw.odds);
  if (!odds) return { error: 'Enter the odds for each selection, like 5/4, Evens or 2.25' };
  if (odds.decimal > 101) return { error: 'Odds above 100/1 can\'t be used for a single selection' };
  const H = match.home_team, A = match.away_team;
  const side = (p) => (p === 'home' ? H : p === 'away' ? A : null);
  const pick = String(raw.pick == null ? '' : raw.pick);
  const leg = { match_id: match.id, gw: match.gameweek, home: H, away: A, kickoff: match.kickoff_time, market, pick, line: null,
    player_id: null, player_name: null, odds_text: odds.text, odds_decimal: odds.decimal, label: '', result: null };
  switch (market) {
    case 'result':
      if (!['home', 'draw', 'away'].includes(pick)) return { error: 'Pick home, draw or away' };
      leg.label = pick === 'draw' ? 'Draw' : `${side(pick)} to win`; break;
    case 'double_chance':
      if (!['home_draw', 'draw_away', 'home_away'].includes(pick)) return { error: 'Pick a double chance' };
      leg.label = pick === 'home_draw' ? `${H} or draw` : pick === 'draw_away' ? `Draw or ${A}` : `${H} or ${A}`; break;
    case 'btts':
      if (!['yes', 'no'].includes(pick)) return { error: 'Pick yes or no' };
      leg.label = `Both teams to score: ${pick === 'yes' ? 'Yes' : 'No'}`; break;
    case 'total_goals': {
      const line = Number(raw.line);
      if (!['over', 'under'].includes(pick) || !VBET_GOAL_LINES.includes(line)) return { error: 'Pick over or under and a goals line' };
      leg.line = line; leg.label = `${pick === 'over' ? 'Over' : 'Under'} ${line} goals`; break;
    }
    case 'correct_score': {
      const m = pick.match(/^(\d{1,2})-(\d{1,2})$/);
      if (!m || +m[1] > 9 || +m[2] > 9) return { error: 'Enter a correct score like 2-1' };
      leg.pick = `${+m[1]}-${+m[2]}`; leg.label = `Correct score ${H} ${+m[1]}-${+m[2]} ${A}`; break;
    }
    case 'win_to_nil':
      if (!['home', 'away'].includes(pick)) return { error: 'Pick a team' };
      leg.label = `${side(pick)} to win to nil`; break;
    case 'clean_sheet':
      if (!['home', 'away'].includes(pick)) return { error: 'Pick a team' };
      leg.label = `${side(pick)} to keep a clean sheet`; break;
    default: {
      const p = playerById[Number(raw.player_id)];
      if (!p) return { error: 'Pick a player' };
      const pSide = p.team === teamIdByName[H] ? 'home' : p.team === teamIdByName[A] ? 'away' : null;
      if (!pSide) return { error: `${p.web_name} doesn't play for ${H} or ${A}` };
      if (p.status === 'u') return { error: `${p.web_name} isn't available` };
      if (doubleGwTeams.has(side(pSide))) return { error: `${side(pSide)} play twice this gameweek, so player bets on their games can't be checked` };
      leg.player_id = p.id; leg.player_name = p.web_name; leg.pick = pSide;
      if (market === 'player_score') {
        const line = Number(raw.line || 1);
        if (![1, 2, 3].includes(line)) return { error: 'Pick anytime, 2+ or hat-trick' };
        leg.line = line; leg.label = line === 1 ? `${p.web_name} to score` : line === 2 ? `${p.web_name} to score 2+` : `${p.web_name} to score a hat-trick`;
      } else if (market === 'player_assist') {
        leg.label = `${p.web_name} to assist`;
      } else if (market === 'player_card') {
        leg.label = `${p.web_name} to be shown a card`;
      } else {
        const line = Number(raw.line);
        if (p.element_type !== 1) return { error: 'Saves bets are for goalkeepers only' };
        if (!VBET_SAVE_LINES.includes(line)) return { error: 'Pick a saves line' };
        leg.line = line; leg.label = `${p.web_name} over ${line} saves`;
      }
    }
  }
  return { leg };
}

// One leg's result: 'won' | 'lost' | 'void', or null while we're still waiting.
function vbetJudge(leg, m, stat) {
  const ko = new Date((m && m.kickoff_time) || leg.kickoff).getTime();   // the match's real kick-off (it may have moved)
  const late = Date.now() - ko > VBET_VOID_AFTER_MS;
  const finished = m && m.status === 'finished' && m.home_score != null && m.away_score != null;
  if (!finished) return late ? 'void' : null;
  const h = Number(m.home_score), a = Number(m.away_score);
  const win = (x) => (x ? 'won' : 'lost');
  switch (leg.market) {
    case 'result': return win(leg.pick === 'home' ? h > a : leg.pick === 'away' ? a > h : h === a);
    case 'double_chance': return win(leg.pick === 'home_draw' ? h >= a : leg.pick === 'draw_away' ? a >= h : h !== a);
    case 'btts': return win((h > 0 && a > 0) === (leg.pick === 'yes'));
    case 'total_goals': return win(leg.pick === 'over' ? h + a > leg.line : h + a < leg.line);
    case 'correct_score': return win(`${h}-${a}` === leg.pick);
    case 'win_to_nil': return win(leg.pick === 'home' ? h > a && a === 0 : a > h && h === 0);
    case 'clean_sheet': return win(leg.pick === 'home' ? a === 0 : h === 0);
  }
  // player bets: wait for the stats synced after this match (up to 3 days)
  const fresh = stat && stat.synced_at && new Date(stat.synced_at).getTime() >= ko + VBET_STATS_SETTLE_MS;
  if (!fresh) return late ? (stat ? vbetJudgePlayer(leg, stat) : 'void') : null;
  return vbetJudgePlayer(leg, stat);
}
function vbetJudgePlayer(leg, s) {
  if (!s.minutes) return 'void';                       // didn't play: void, like a bookie
  if (leg.market === 'player_score') return (s.goals_scored || 0) >= leg.line ? 'won' : 'lost';
  if (leg.market === 'player_assist') return (s.assists || 0) >= 1 ? 'won' : 'lost';
  if (leg.market === 'player_card') return (s.yellow_cards || 0) + (s.red_cards || 0) >= 1 ? 'won' : 'lost';
  if (leg.market === 'gk_saves') return (s.saves || 0) > leg.line ? 'won' : 'lost';
  return null;
}

// Settles every pending verified bet (or just those in the given challenges)
// as far as the real results allow. Safe to call often: it only writes changes.
async function settleVerifiedBets(db, masterDb, challengeIds) {
  let q = db.from('bet_challenge_bets').select('*').eq('verified', true).eq('status', 'pending');
  if (challengeIds && challengeIds.length) q = q.in('challenge_id', challengeIds);
  const { data: bets } = await q;
  if (!bets || !bets.length) return 0;
  const legsAll = bets.flatMap(b => b.legs || []);
  const matchIds = [...new Set(legsAll.map(l => l.match_id))];
  const { data: matches } = await masterDb.from('matches').select('id, gameweek, home_team, away_team, kickoff_time, home_score, away_score, status').in('id', matchIds);
  const matchById = {}; (matches || []).forEach(m => { matchById[m.id] = m; });
  const statByKey = {};
  const pl = legsAll.filter(l => l.player_id);
  for (const gw of [...new Set(pl.map(l => l.gw))]) {
    const ids = [...new Set(pl.filter(l => l.gw === gw).map(l => l.player_id))];
    const { data: rows } = await masterDb.from('player_gameweek_stats').select('player_id, gameweek, goals_scored, assists, yellow_cards, red_cards, saves, minutes, synced_at').eq('gameweek', gw).in('player_id', ids);
    (rows || []).forEach(r => { statByKey[`${r.gameweek}:${r.player_id}`] = r; });
  }
  let settled = 0;
  for (const b of bets) {
    let changed = false;
    const legs = (b.legs || []).map(l => {
      if (l.result) return l;
      const r = vbetJudge(l, matchById[l.match_id], l.player_id ? statByKey[`${l.gw}:${l.player_id}`] : null);
      if (r) { changed = true; return { ...l, result: r }; }
      return l;
    });
    if (!changed) continue;
    const upd = { legs };
    if (legs.some(l => l.result === 'lost')) { upd.status = 'lost'; upd.actual_return = null; }
    else if (legs.every(l => l.result)) {
      const live = legs.filter(l => l.result === 'won');
      if (!live.length) { upd.status = 'void'; upd.actual_return = null; }
      else { upd.status = 'won'; upd.actual_return = Math.round(b.stake * live.reduce((x, l) => x * Number(l.odds_decimal), 1)); }
    }
    if (upd.status) upd.settled_at = new Date().toISOString();
    await db.from('bet_challenge_bets').update(upd).eq('id', b.id).eq('status', 'pending');
    if (upd.status) {
      settled++;
      const { data: ch } = await db.from('bet_challenges').select('*').eq('id', b.challenge_id).maybeSingle();
      if (ch) await recomputeBetChallenge(db, ch);
    }
  }
  return settled;
}

// ================= Season tournament prizes (1st / 2nd / 3rd) =================
// The prize for each finishing place, in pence. A tournament can set its own
// in prize_places (e.g. [18000, 8000, 4000]); if not, the standard rule:
//   6+ players: 3rd = double the entry fee, the rest split 70/30 between
//               1st and 2nd (2nd rounded to the nearest £5)
//   4-5 players: 1st and 2nd only, 70/30
//   3 or fewer: winner takes all
function prizePlacesFor(t, entryCount) {
  if (Array.isArray(t.prize_places) && t.prize_places.length && t.prize_places.every(v => Number.isInteger(v) && v >= 0)) return t.prize_places;
  const fee = t.entry_fee || 0, pot = fee * entryCount;
  if (pot <= 0) return [];
  if (entryCount >= 6) {
    const third = 2 * fee, rest = pot - third, second = Math.round(rest * 0.3 / 500) * 500;
    return [rest - second, second, third];
  }
  if (entryCount >= 4) { const second = Math.round(pot * 0.3 / 500) * 500; return [pot - second, second]; }
  return [pot];
}

// entries sorted best first. Players level on points share the prizes for
// the places they take up between them (two tied for 1st split 1st + 2nd).
function splitPrizesByPlace(entries, places) {
  const awards = [];
  let pos = 0;
  while (pos < entries.length && pos < places.length) {
    const pts = entries[pos].entry_points || 0;
    let end = pos;
    while (end + 1 < entries.length && (entries[end + 1].entry_points || 0) === pts) end++;
    const group = entries.slice(pos, end + 1);
    const total = places.slice(pos, end + 1).reduce((s, v) => s + v, 0);
    const share = Math.floor(total / group.length);
    let spare = total - share * group.length;   // odd pennies go to the first in the group
    group.forEach(e => { const amount = share + (spare > 0 ? 1 : 0); if (spare > 0) spare--; if (amount > 0) awards.push({ id: e.id, place: pos + 1, amount }); });
    pos = end + 1;
  }
  return awards;
}
function ordinalSuffix(n) { return n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'; }

// A user's profile photo for leaderboards: only when they've uploaded one
// (same rule as the profile page), otherwise null so pages show initials.
function pickAvatarUrl(u) {
  return (u && u.avatar_type === 'upload' && u.avatar_url) ? u.avatar_url : null;
}

const POSITION_KEY = { 1: 'gk', 2: 'def', 3: 'mid', 4: 'fwd' };

// ================= HEAD-TO-HEAD MODEL =================
// Every player's own actions affect only that player's own value —
// nothing shared, nothing pooled. The head-to-head layer is a pure
// transfer between two matched squads: whatever one gains, the other
// loses, by construction — guaranteed zero-sum, no rounding-drift
// corrections needed anywhere.
// Permanent, queryable record of what actually happened, when — replaces
// digging through ad-hoc SQL and ephemeral server console logs to work
// out what went wrong after the fact. Never allowed to break the real
// operation it's describing: a logging failure is swallowed and printed
// to console, nothing more.
// current_entries used to only ever be updated by the normal "Enter Now"
// join flow's fragile +1 increment — any other path that creates entries
// directly (every seed/test tool) silently bypassed it, so the stored
// count drifted from reality the moment any seeding tool ran. Confirmed
// as a real, live drift: after seeding 33 test accounts, the column
// still said 1 while the real count was 34. The display layer already
// recomputes real counts when listing tournaments, so this was never
// visibly wrong to a user browsing normally — but the raw column itself
// was still incorrect for anyone reading the database directly. This
// recomputes from the real table instead of trusting/incrementing a
// cached number, so it can never drift no matter which path created
// the entries.
async function syncEntryCount(supabaseAdmin, schemaName, tournamentId) {
  try {
    const { count, error: countErr } = await supabaseAdmin
      .schema(schemaName).from('tournament_entries')
      .select('id', { count: 'exact', head: true })
      .eq('tournament_id', tournamentId);
    if (countErr) { console.error(`syncEntryCount count failed (${schemaName}):`, countErr); return; }

    const updatePayload = { current_entries: count || 0 };

    // Real, widespread fix: prize_pool was never actually updated
    // anywhere in the shared join path (Predictions, LMS, Fantasy,
    // Champions League) - confirmed showing stale £0 on both individual
    // tournament pages and the hub's own cards for real, paying
    // entrants. Only Darts had this correct, in a separate code path.
    // Recomputed here from real entry_fee × real entry count, same
    // "recompute from source of truth" approach as current_entries
    // above, rather than an incrementally-updated number that could
    // drift or race. Stock Market genuinely has no prize_pool column at
    // all, so this is skipped there rather than erroring.
    if (schemaName !== 'stockmarket') {
      const { data: tournamentForPool } = await supabaseAdmin
        .schema(schemaName).from('tournaments').select(schemaName === 'lms' ? '*' : 'entry_fee').eq('id', tournamentId).maybeSingle();
      if (tournamentForPool && schemaName === 'lms' && tournamentForPool.restart_of) {
        updatePayload.prize_pool = await lmsPotFor(supabaseAdmin, tournamentForPool);
      } else if (tournamentForPool && typeof tournamentForPool.entry_fee === 'number') {
        updatePayload.prize_pool = (count || 0) * tournamentForPool.entry_fee;
      }
    }

    const { error: updateErr } = await supabaseAdmin
      .schema(schemaName).from('tournaments')
      .update(updatePayload)
      .eq('id', tournamentId);
    if (updateErr) console.error(`syncEntryCount update failed (${schemaName}):`, updateErr);
  } catch (err) {
    console.error(`syncEntryCount threw (${schemaName}):`, err);
  }
}

async function logPlatformEvent(supabaseAdmin, { tournament_type, tournament_id = null, gameweek = null, event_type, severity = 'info', message, details = null }) {
  try {
    const { error } = await supabaseAdmin.from('platform_event_log').insert({
      tournament_type, tournament_id, gameweek, event_type, severity, message, details
    });
    if (error) console.error('logPlatformEvent insert failed:', error, { tournament_type, event_type, message });
  } catch (err) {
    console.error('logPlatformEvent threw:', err, { tournament_type, event_type, message });
  }
}

const FLAT_REWARDS = {
  goal: 300, assist: 150, yellow_card: -150, red_card: -300,
  clean_sheet: 125, save: 30, save_cap: 5,
  gk_goal_conceded: -75, gk_goal_conceded_cap: 4,
  outfield_goal_conceded: -75, outfield_goal_conceded_cap: 4
  // No position-based bonus on goals/assists — flat rate for every
  // position. The cost multiplier (climbing 1x -> 2x -> 3x -> 4x across
  // relegation stages) is what's meant to drive bigger swings later in
  // the tournament, not position weighting.
};

// Computes one player's own raw value change for the gameweek, floored
// so a single slot's own actions never push them below zero. Also
// returns whether they had a "negative" week (cards/conceded), needed
// later to decide who pays first when their squad loses.
function computePlayerRawChange(position, stats, currentValue) {
  let delta = 0;
  let hadNegative = false;

  const goals = Math.min(stats.goals_scored || 0, 99);
  const assists = Math.min(stats.assists || 0, 99);
  if (goals > 0) delta += goals * FLAT_REWARDS.goal;
  if (assists > 0) delta += assists * FLAT_REWARDS.assist;
  if ((stats.yellow_cards || 0) > 0) { delta += stats.yellow_cards * FLAT_REWARDS.yellow_card; hadNegative = true; }
  if ((stats.red_cards || 0) > 0) { delta += stats.red_cards * FLAT_REWARDS.red_card; hadNegative = true; }

  if (position === 'gk') {
    if ((stats.clean_sheets || 0) > 0) delta += FLAT_REWARDS.clean_sheet;
    const cappedSaves = Math.min(stats.saves || 0, FLAT_REWARDS.save_cap);
    if (cappedSaves > 0) delta += cappedSaves * FLAT_REWARDS.save;
    // Real fix, confirmed live: an injured player with genuinely zero
    // minutes played was still being penalized for their team conceding
    // - they weren't on the pitch at all, so this now only applies if
    // they genuinely played.
    const cappedConceded = Math.min(stats.goals_conceded || 0, FLAT_REWARDS.gk_goal_conceded_cap);
    if (cappedConceded > 0 && (stats.minutes || 0) > 0) { delta += cappedConceded * FLAT_REWARDS.gk_goal_conceded; hadNegative = true; }
  } else {
    if ((stats.team_goals_conceded || 0) > 0 && (stats.minutes || 0) > 0) {
      delta += stats.team_goals_conceded * FLAT_REWARDS.outfield_goal_conceded;
      hadNegative = true;
    }
  }

  const newValue = Math.max(0, currentValue + delta);
  const actualChange = newValue - currentValue;
  return { newValue, rawDelta: delta, actualChange, hadNegative };
}

// Breaks one player's gameweek into separate categorized amounts, so the
// settlement can process them in strict priority order (goals, then
// assists, then saves, then clean sheets) when the funding squad doesn't
// have enough to cover everything.
function computePlayerEventBreakdown(position, stats, costMultiplier, rewardsOverride) {
  const R = rewardsOverride || FLAT_REWARDS;
  const mult = costMultiplier || 1;
  const goals = Math.min(stats.goals_scored || 0, 99);
  const assists = Math.min(stats.assists || 0, 99);
  const goalRate = R.goal;
  const assistRate = R.assist;
  const goalAmt = Math.round(goals * goalRate * mult);
  const assistAmt = Math.round(assists * assistRate * mult);
  const yellowAmt = Math.round((stats.yellow_cards || 0) * R.yellow_card * mult);
  const redAmt = Math.round((stats.red_cards || 0) * R.red_card * mult);
  let cleanSheetAmt = 0, saveAmt = 0, concededAmt = 0;
  if (position === 'gk') {
    if ((stats.clean_sheets || 0) > 0) cleanSheetAmt = Math.round(R.clean_sheet * mult);
    const cappedSaves = Math.min(stats.saves || 0, R.save_cap);
    saveAmt = Math.round(cappedSaves * R.save * mult);
    const cappedConceded = Math.min(stats.goals_conceded || 0, R.gk_goal_conceded_cap);
    concededAmt = Math.round(cappedConceded * R.gk_goal_conceded * mult);
  } else {
    const cappedTeamConceded = Math.min(stats.team_goals_conceded || 0, R.outfield_goal_conceded_cap);
    concededAmt = Math.round(cappedTeamConceded * R.outfield_goal_conceded * mult);
  }
  return { goalAmt, assistAmt, saveAmt, cleanSheetAmt, yellowAmt, redAmt, concededAmt };
}

// The one, unified settlement mechanic — used identically for the live,
// provisional view AND the real, final, persisted result. A player's own
// events apply directly and fund/are funded by the opponent squad,
// evenly, in strict priority order (goals, assists, saves, clean sheets)
// so that if the funding squad runs short, the least important category
// gets shortchanged first, never goals. Negative events (cards, team
// conceded) apply directly too, floored at the player's own value, and
// credit the other squad. Provably zero-sum for the pair, event by
// event, by construction.
//
// "Didn't play = value locked": a player who doesn't get on the pitch
// (0 minutes), or is benched in the squad (is_sub), is FROZEN for the
// gameweek. They have no events of their own (not even team goals
// conceded), and they're left out of the funding pool entirely — they
// neither pay a share of the opponent's positive actions nor receive a
// share of the opponent's negative ones. The squad's players who did play
// cover it between them instead.
//
// A player stays locked until he actually gets on the pitch (minutes > 0),
// in the live view as well as the final settlement — so someone who
// doesn't play never shows any movement at any point in the week. A
// player whose match hasn't kicked off yet is locked for now and joins
// in the moment he plays. (opts is still accepted for callers that pass
// { final: true }; the rule is the same either way.)
function prepSquadForSettlement(squad, statsByPid, concededByTeam, costMultiplier, rewardsOverride, opts) {
  return squad.filter(s => !s.empty).map(s => {
    const stats = statsByPid[s.player_id] || {};
    const didNotPlay = !((stats.minutes || 0) > 0);
    // locked_this_gameweek: a free replacement signed mid-gameweek (see
    // stockmarket_buy_replacement) sits the rest of that gameweek out.
    const frozen = !!s.is_sub || didNotPlay || !!s.locked_this_gameweek;
    // Prefer the team snapshotted at the moment these stats were synced
    // (immune to any later transfer) — fall back to the squad's own
    // stored team only for older rows synced before this snapshot existed.
    const effectiveTeam = stats.team || s.team;
    const teamConceded = concededByTeam[effectiveTeam] || 0;
    const events = frozen
      ? { goalAmt: 0, assistAmt: 0, saveAmt: 0, cleanSheetAmt: 0, yellowAmt: 0, redAmt: 0, concededAmt: 0 }
      : computePlayerEventBreakdown(s.position, { ...stats, team_goals_conceded: teamConceded }, costMultiplier, rewardsOverride);
    return {
      ...s, liveValue: Math.round(s.value || 0), events,
      gwStats: {
        goals: stats.goals_scored || 0, assists: stats.assists || 0, yellow_cards: stats.yellow_cards || 0,
        red_cards: stats.red_cards || 0, clean_sheets: stats.clean_sheets || 0,
        goals_conceded: s.position === 'gk' ? (stats.goals_conceded || 0) : teamConceded, saves: stats.saves || 0,
        minutes: stats.minutes || 0,
        // Saved with the week's stats so history, audits and the page all
        // know this player's value was locked this gameweek.
        frozen
      },
      received: 0, paid: 0, shortBy: 0, benched: !!s.is_sub, frozen,
      ownEventReceived: 0, ownEventPaid: 0 // this player's OWN events only — not funding credits from the opponent
    };
  });
}

// Settles one matchup pair using already-prepped player objects (mutated
// in place). A player's own event funds directly from the opponent's
// capacity only — if the opponent can't cover it in full, the shortfall
// is real and gets flagged, not covered by anyone else.
function settleUnified(provA, provB) {
  const distributeExact = (funders, amount) => {
    const n = funders.length;
    if (n === 0 || amount === 0) return;
    if (amount > 0) {
      // Paying out: nobody can be charged more than he's worth. The first
      // pass is the exact same even split as always (so when everyone can
      // afford their share, the result is identical to before); anything a
      // player couldn't cover is then shared by his teammates who still
      // have value left, round after round, until it's all paid.
      // (funders is always the "played" pool — locked players are never in it.)
      const debit = new Map(funders.map(o => [o, 0]));
      let remaining = amount;
      let active = funders.slice();
      while (remaining > 0 && active.length > 0) {
        const m = active.length;
        const base = Math.floor(remaining / m);
        const rem = remaining - base * m;
        const next = [];
        let taken = 0;
        active.forEach((o, i) => {
          const want = base + (i < rem ? 1 : 0);
          const left = Math.max(0, Math.round(o.liveValue) - debit.get(o));
          const d = Math.min(want, left);
          debit.set(o, debit.get(o) + d);
          taken += d;
          if (left - d > 0) next.push(o);
        });
        remaining -= taken;
        active = next;
        if (taken === 0) break;
      }
      // Safety net only: the caller never asks for more than the pool
      // holds, but if it ever did, the rest is split evenly (as before)
      // so the matchup always stays zero-sum.
      if (remaining > 0) {
        const b = Math.trunc(remaining / n), r = remaining - b * n;
        funders.forEach((o, i) => debit.set(o, debit.get(o) + b + (i < r ? 1 : 0)));
      }
      funders.forEach(o => {
        const d = debit.get(o);
        o.liveValue = Math.round(o.liveValue - d);
        if (d > 0) o.paid = (o.paid || 0) + d;
        else o.received = (o.received || 0);
      });
      return;
    }
    const base = Math.trunc(amount / n);
    const remainder = amount - base * n;
    const sign = remainder > 0 ? 1 : (remainder < 0 ? -1 : 0);
    funders.forEach((o, i) => {
      const extra = i < Math.abs(remainder) ? sign : 0;
      const debit = base + extra;
      o.liveValue = Math.round(o.liveValue - debit);
      if (debit > 0) o.paid = (o.paid || 0) + debit;
      else o.received = (o.received || 0) + (-debit);
    });
  };

  // Only players who actually played take part in funding — a frozen
  // (didn't play / benched) player's value is locked for the week.
  const poolA = provA.filter(p => !p.frozen);
  const poolB = provB.filter(p => !p.frozen);
  let capacityA = poolA.reduce((s, p) => s + p.liveValue, 0);
  let capacityB = poolB.reduce((s, p) => s + p.liveValue, 0);

  const fundEvent = (p, amt, opponentPool, getOppCapacity, setOppCapacity) => {
    const actual = Math.min(amt, Math.max(0, getOppCapacity()));
    if (actual > 0) {
      p.liveValue = Math.round(p.liveValue + actual);
      p.received = (p.received || 0) + actual;
      p.ownEventReceived = (p.ownEventReceived || 0) + actual;
      distributeExact(opponentPool, actual);
      setOppCapacity(getOppCapacity() - actual);
    }
    if (actual < amt) p.shortBy += (amt - actual);
  };

  const priorityKeys = ['goalAmt', 'assistAmt', 'saveAmt', 'cleanSheetAmt'];
  for (const key of priorityKeys) {
    provA.forEach(p => {
      const amt = p.events[key];
      if (!amt || amt <= 0) return;
      fundEvent(p, amt, poolB, () => capacityB, (v) => { capacityB = v; });
    });
    provB.forEach(p => {
      const amt = p.events[key];
      if (!amt || amt <= 0) return;
      fundEvent(p, amt, poolA, () => capacityA, (v) => { capacityA = v; });
    });
  }

  const applyNegative = (mySide, otherPool) => {
    // Zero-sum guard: if nobody on the other side played, there's no one
    // to pay the loss to, so it isn't taken at all (money never vanishes).
    if (otherPool.length === 0) return;
    mySide.forEach(p => {
      const negTotal = (p.events.yellowAmt || 0) + (p.events.redAmt || 0) + (p.events.concededAmt || 0);
      if (negTotal >= 0) return;
      const actualLoss = Math.min(-negTotal, p.liveValue);
      p.liveValue = Math.round(p.liveValue - actualLoss);
      p.paid = (p.paid || 0) + actualLoss;
      p.ownEventPaid = (p.ownEventPaid || 0) + actualLoss; // this IS this player's own event
      distributeExact(otherPool, -actualLoss);
    });
  };
  applyNegative(provA, poolB);
  applyNegative(provB, poolA);
}

// Convenience wrapper for the LIVE view (just the two matched squads).
function computeUnifiedSettlement(squadA, squadB, statsByPid, concededByTeam, costMultiplier) {
  const provA = prepSquadForSettlement(squadA, statsByPid, concededByTeam, costMultiplier);
  const provB = prepSquadForSettlement(squadB, statsByPid, concededByTeam, costMultiplier);
  settleUnified(provA, provB);
  return { provA, provB };
}
const POSITION_ELEMENT_TYPE = { gk: 1, def: 2, mid: 3, fwd: 4 };

function recomputeEntryValue(supabaseAdmin, tournamentId, squad) {
  return Math.round(squad.reduce((sum, s) => sum + (s.empty ? (s.reserved_value || 0) : (s.value || 0)), 0));
}

async function getTeamGoalsConcededMap(masterDb, gameweek) {
  const { data: matches } = await masterDb.from('matches').select('home_team, away_team, home_score, away_score, status').eq('gameweek', gameweek);
  const map = {};
  (matches || []).forEach(m => {
    // Only count matches that have actually started — staged scores sit
    // on 'upcoming' matches in the test rig, and in production a score
    // only exists once a game is genuinely underway. Final settlement is
    // unaffected: it only ever runs once every match is 'finished'.
    if (m.status !== 'live' && m.status !== 'finished') return;
    map[m.home_team] = m.away_score || 0;
    map[m.away_team] = m.home_score || 0;
  });
  return map;
}

// Pairs everyone up for a gameweek as soon as it begins — before any
// real match has kicked off, let alone finished. This is what lets a
// user see WHO they're facing before any scores come in, same as a
// real head-to-head league. Idempotent: safe to call every reload,
// only actually creates rows the first time for a given gameweek.
async function ensureMatchupsForGameweek(supabaseAdmin, tournamentId, gameweek) {
  const { data: existing } = await supabaseAdmin
    .schema('stockmarket').from('matchups')
    .select('id').eq('tournament_id', tournamentId).eq('gameweek', gameweek).limit(1);
  if (existing && existing.length > 0) return { ok: true, alreadyPaired: true };

  // Atomic claim BEFORE generating anything, same idiom as
  // last_processed_gameweek elsewhere in this file. The check above is
  // just a fast read-only skip for the common case (matchups already
  // exist); this claim is what actually prevents the race — without it,
  // two simultaneous calls (e.g. several users loading the page the
  // instant a gameweek goes live) could both pass the check above before
  // either INSERT lands, and each would generate a DIFFERENT random
  // pairing for the same gameweek, corrupting matchup data. Only the
  // request that wins this claim proceeds to generate/insert; the other
  // returns immediately as "someone else is handling it".
  const { data: claimed, error: claimErr } = await supabaseAdmin
    .schema('stockmarket').from('tournaments')
    .update({ matchups_generated_gameweek: gameweek })
    .eq('id', tournamentId)
    .or(`matchups_generated_gameweek.is.null,matchups_generated_gameweek.lt.${gameweek}`)
    .select('id')
    .maybeSingle();
  if (claimErr) { console.error('ensureMatchupsForGameweek claim error:', claimErr); return { ok: false, step: 'claim', error: claimErr.message }; }
  if (!claimed) return { ok: true, alreadyPaired: true }; // another request already claimed/generated this gameweek

  const { data: entries } = await supabaseAdmin
    .schema('stockmarket').from('tournament_entries')
    .select('id').eq('tournament_id', tournamentId).eq('squad_locked', true).eq('relegated', false);
  if (!entries || entries.length === 0) {
    // Nothing to pair yet — roll back the claim so a later call (once
    // entries actually exist) can still retry instead of being
    // permanently locked out by the claim we just made above.
    await supabaseAdmin.schema('stockmarket').from('tournaments')
      .update({ matchups_generated_gameweek: null }).eq('id', tournamentId).eq('matchups_generated_gameweek', gameweek);
    return { ok: false, step: 'no entries' };
  }

  let pool = entries.map(e => e.id);

  // Set aside a bye first if the pool is odd, so the pairing algorithm
  // below only ever runs on an even-length pool — otherwise the one
  // naturally-unpaired entry would look like a failed pairing attempt
  // rather than the expected bye, breaking the retry logic.
  let byeEntryId = null;
  if (pool.length % 2 === 1) {
    const byeIndex = Math.floor(Math.random() * pool.length);
    byeEntryId = pool[byeIndex];
    pool = pool.filter((_, i) => i !== byeIndex);
  }

  // Every past pairing this tournament (any prior gameweek), used to
  // avoid repeat opponents. Byes (entry_id_2 null) are naturally
  // excluded since there's no real opponent to track there.
  const { data: pastMatchups } = await supabaseAdmin
    .schema('stockmarket').from('matchups')
    .select('entry_id_1, entry_id_2')
    .eq('tournament_id', tournamentId)
    .lt('gameweek', gameweek);
  const playedPairs = new Set();
  (pastMatchups || []).forEach(m => {
    if (m.entry_id_2) {
      playedPairs.add(`${m.entry_id_1}|${m.entry_id_2}`);
      playedPairs.add(`${m.entry_id_2}|${m.entry_id_1}`);
    }
  });
  const hasPlayed = (a, b) => playedPairs.has(`${a}|${b}`);

  function shuffled(arr) {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  // Genuine attempt at a zero-repeat pairing — random shuffle, then a
  // greedy pass that skips any pairing already played this tournament.
  // If a shuffle can't find a full valid pairing (an entry left with no
  // unplayed opponent remaining), that attempt is discarded and retried
  // with a fresh shuffle, up to a reasonable number of tries.
  function tryZeroRepeatPairing() {
    const order = shuffled(pool);
    const used = new Set();
    const pairs = [];
    for (let i = 0; i < order.length; i++) {
      const a = order[i];
      if (used.has(a)) continue;
      let partner = null;
      for (let j = i + 1; j < order.length; j++) {
        const b = order[j];
        if (!used.has(b) && !hasPlayed(a, b)) { partner = b; break; }
      }
      if (partner === null) return null; // this attempt failed, caller retries
      used.add(a); used.add(partner);
      pairs.push([a, partner]);
    }
    return pairs;
  }

  let pairs = null;
  const MAX_ATTEMPTS = 200;
  for (let attempt = 0; attempt < MAX_ATTEMPTS && !pairs; attempt++) {
    pairs = tryZeroRepeatPairing();
  }

  if (!pairs) {
    // Only reachable very late in a long-running tournament with a small
    // enough pool that every possible pairing has already happened at
    // least once — mathematically, some repeat becomes unavoidable at
    // that point. Rather than fail outright and block the gameweek,
    // fall back to whichever of several random attempts has the fewest
    // repeats, so the tournament can always continue.
    let best = null, bestRepeats = Infinity;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const order = shuffled(pool);
      const candidate = [];
      for (let i = 0; i < order.length - 1; i += 2) candidate.push([order[i], order[i + 1]]);
      const repeats = candidate.filter(([a, b]) => hasPlayed(a, b)).length;
      if (repeats < bestRepeats) { bestRepeats = repeats; best = candidate; if (repeats === 0) break; }
    }
    pairs = best;
    console.warn(`ensureMatchupsForGameweek: no zero-repeat pairing possible for tournament ${tournamentId} GW${gameweek}, using best available (${bestRepeats} repeat(s)).`);
  }

  const rows = pairs.map(([a, b]) => ({ tournament_id: tournamentId, gameweek, entry_id_1: a, entry_id_2: b, settled: false }));
  // Odd one out still gets a real, visible bye row rather than being
  // silently dropped, even though the plan is to avoid odd numbers.
  if (byeEntryId) {
    rows.push({ tournament_id: tournamentId, gameweek, entry_id_1: byeEntryId, entry_id_2: null, settled: true });
  }

  if (rows.length > 0) {
    const { error } = await supabaseAdmin.schema('stockmarket').from('matchups').insert(rows);
    if (error) {
      console.error('ensureMatchupsForGameweek insert failed — rolling back claim so a later call can retry:', error);
      // Same reasoning as relegation's rollback: a failed write must not
      // leave a permanent claim behind, or this gameweek's pairing would
      // be stuck forever with no way to ever retry it. Confirmed as a
      // real gap by external audit — the claim was already correctly
      // atomic against DOUBLE generation, but not against a genuine
      // write failure after a successful claim.
      await supabaseAdmin.schema('stockmarket').from('tournaments')
        .update({ matchups_generated_gameweek: null }).eq('id', tournamentId).eq('matchups_generated_gameweek', gameweek);
      return { ok: false, step: 'insert', error: error.message };
    }

    // Don't trust the insert call's lack of an error — verify the rows
    // are genuinely there before declaring success, same discipline as
    // the relegation fix.
    const { count: verifyCount } = await supabaseAdmin
      .schema('stockmarket').from('matchups')
      .select('id', { count: 'exact', head: true })
      .eq('tournament_id', tournamentId).eq('gameweek', gameweek);
    if ((verifyCount || 0) < rows.length) {
      console.error(`ensureMatchupsForGameweek: insert reported success but only ${verifyCount || 0}/${rows.length} rows verified present — rolling back claim.`);
      await supabaseAdmin.schema('stockmarket').from('tournaments')
        .update({ matchups_generated_gameweek: null }).eq('id', tournamentId).eq('matchups_generated_gameweek', gameweek);
      return { ok: false, step: 'verify', error: `only ${verifyCount || 0}/${rows.length} rows confirmed` };
    }
  }
  return { ok: true, alreadyPaired: false, pairs: rows.length };
}

async function processHeadToHeadGameweek(supabaseAdmin, masterDb, tournamentId, gameweek) {
  const { data: claimed } = await supabaseAdmin
    .schema('stockmarket').from('tournaments')
    .update({ last_processed_gameweek: gameweek })
    .eq('id', tournamentId)
    .neq('status', 'finished')
    .or(`last_processed_gameweek.is.null,last_processed_gameweek.lt.${gameweek}`)
    .select('id, end_gameweek, gameweek')
    .maybeSingle();
  if (!claimed) return { ok: false, step: 'claim' };

  // Pairing should already exist (created as soon as the gameweek began),
  // but ensure it here too as a safety net in case this is the very first
  // time anyone's loaded the page this gameweek.
  await ensureMatchupsForGameweek(supabaseAdmin, tournamentId, gameweek);

  const { data: matchupRowsExisting } = await supabaseAdmin
    .schema('stockmarket').from('matchups')
    .select('*').eq('tournament_id', tournamentId).eq('gameweek', gameweek).eq('settled', false);

  const { data: entries } = await supabaseAdmin
    .schema('stockmarket').from('tournament_entries')
    .select('*').eq('tournament_id', tournamentId).eq('squad_locked', true).eq('relegated', false);
  if (!entries || entries.length === 0) return { ok: false, step: 'no entries' };

  const { data: tRow } = await supabaseAdmin
    .schema('stockmarket').from('tournaments')
    .select('cost_multiplier').eq('id', tournamentId).maybeSingle();
  const costMultiplier = (tRow && tRow.cost_multiplier) || 1;

  // Gather every distinct player_id across every squad, fetch their
  // GW stats once, plus each real team's goals conceded this gameweek.
  const allPlayerIds = [...new Set(entries.flatMap(e => (e.squad_players || []).filter(s => !s.empty).map(s => s.player_id)))];
  const { data: statRows } = allPlayerIds.length > 0
    ? await masterDb.from('player_gameweek_stats').select('*').eq('gameweek', gameweek).in('player_id', allPlayerIds)
    : { data: [] };
  const statsByPid = {};
  (statRows || []).forEach(s => { statsByPid[s.player_id] = s; });
  const concededByTeam = await getTeamGoalsConcededMap(masterDb, gameweek);

  // Prep every entry's squad ONCE into shared, mutable player objects.
  // Sharing these same references across every matchup settled this
  // gameweek is what lets a wider-pool funding effect on a squad persist
  // correctly, even when that same squad is later settled in its own
  // separate matchup against someone else.
  const preppedByEntry = {};
  entries.forEach(e => {
    preppedByEntry[e.id] = prepSquadForSettlement(e.squad_players || [], statsByPid, concededByTeam, costMultiplier, undefined, { final: true });
  });

  // Settle each already-paired, not-yet-settled matchup using the exact
  // same mechanic as the live view — a player's own event keeps its full
  // real value, funded directly from the opponent first, in priority
  // order (goals, then assists, then saves, then clean sheets); if the
  // opponent runs short, the remainder falls back to every OTHER squad
  // in the tournament, spread evenly, before finally giving up.
  const historyRows = [];

  const matchupUpdateRows = [];
  for (const row of (matchupRowsExisting || [])) {
    if (!row.entry_id_2) continue; // bye row, nothing to settle
    const provA = preppedByEntry[row.entry_id_1];
    const provB = preppedByEntry[row.entry_id_2];
    if (!provA || !provB) continue;

    settleUnified(provA, provB);

    const totalA = provA.reduce((s, p) => s + p.liveValue, 0);
    const totalB = provB.reduce((s, p) => s + p.liveValue, 0);
    const startA = provA.reduce((s, p) => s + (p.value || 0), 0);
    const startB = provB.reduce((s, p) => s + (p.value || 0), 0);
    const gapA = totalA - startA, gapB = totalB - startB;

    matchupUpdateRows.push({
      ...row, raw_total_1: gapA, raw_total_2: gapB, gap: Math.abs(gapA - gapB),
      winner_entry_id: gapA === gapB ? null : (gapA > gapB ? row.entry_id_1 : row.entry_id_2),
      settled: true
    });
  }
  // One batch upsert instead of one .update() call per matchup pair.
  // Spreads the full existing row (not just the changed fields) — an
  // upsert's ON CONFLICT DO UPDATE path still gets checked against every
  // NOT NULL constraint as if it might be a fresh insert, confirmed via a
  // real failure on predictions.predictions when only partial rows were
  // sent (tournament_id/gameweek/entry_id_1 are NOT NULL here too).
  if (matchupUpdateRows.length > 0) {
    const { error: matchupUpsertErr } = await supabaseAdmin
      .schema('stockmarket').from('matchups').upsert(matchupUpdateRows, { onConflict: 'id' });
    if (matchupUpsertErr) console.error('Batch matchup settlement upsert failed:', matchupUpsertErr);
  }

  // Save every entry's updated squad + total value, including a full
  // breakdown per player of exactly what happened this gameweek and why.
  // Also permanently log it to player_gw_history — squad_players only
  // ever holds the latest snapshot, this is the full week-by-week record.
  const entryUpdateRows = [];
  for (const entry of entries) {
    const settled = preppedByEntry[entry.id];
    if (!settled) continue;

    const fullSquad = (entry.squad_players || []).map(s => {
      if (s.empty) return s;
      const updated = settled.find(sl => sl.player_id === s.player_id);
      if (!updated) return s;

      const ownEventNet = (updated.ownEventReceived || 0) - (updated.ownEventPaid || 0);
      historyRows.push({
        tournament_id: tournamentId, entry_id: entry.id, gameweek,
        player_id: s.player_id, name: s.name, position: s.position, team: s.team,
        starting_value: s.value || 0, ending_value: Math.round(updated.liveValue),
        raw_change: ownEventNet,
        win_bonus: Math.round(updated.received || 0),
        penalty_paid: Math.round(updated.paid || 0), benched: updated.benched,
        stats: updated.gwStats
      });

      return {
        ...s, value: updated.liveValue,
        last_gw_breakdown: {
          gameweek,
          stats: updated.gwStats,
          benched: updated.benched,
          frozen: !!updated.frozen,
          raw_change: ownEventNet,
          own_event_net: ownEventNet,
          win_bonus: updated.received || 0,
          penalty_paid: updated.paid || 0,
          short_by: updated.shortBy || 0
        }
      };
    });
    // An empty slot (player left the league, free replacement still to
    // pick) still holds its banked reserved_value, same as everywhere else
    // that totals a squad. Counting it as 0 here dropped that money from the
    // entry's total every time a gameweek settled; if that entry was then
    // relegated, the missing amount never reached the survivors and vanished
    // from the pot (GW8 test tournament: 5 empty slots x £4 = the £20 drift).
    const newTotal = Math.round(fullSquad.reduce((sum, s) => sum + (s.empty ? (s.reserved_value || 0) : (s.value || 0)), 0));
    entryUpdateRows.push({
      ...entry, squad_players: fullSquad, last_week_value: entry.current_value, current_value: newTotal
    });
  }
  // One batch upsert instead of one .update() call per entry.
  if (entryUpdateRows.length > 0) {
    const { error: entryUpsertErr } = await supabaseAdmin
      .schema('stockmarket').from('tournament_entries').upsert(entryUpdateRows, { onConflict: 'id' });
    if (entryUpsertErr) console.error('Batch entry settlement upsert failed:', entryUpsertErr);
  }
  if (historyRows.length > 0) {
    // Real fix (upgraded from an earlier delete-then-insert): a genuine
    // unique constraint on (tournament_id, entry_id, player_id, gameweek)
    // already exists at the database level - confirmed directly, not
    // assumed. Using a real upsert against it means the database itself
    // guarantees no duplicate can ever exist, even if two settlement
    // attempts genuinely overlapped in time, rather than relying on this
    // code remembering to clean up beforehand.
    const { error: historyError } = await supabaseAdmin
      .schema('stockmarket').from('player_gw_history')
      .upsert(historyRows, { onConflict: 'tournament_id,entry_id,player_id,gameweek' });
    if (historyError) console.error('player_gw_history upsert failed:', historyError);
  }

  return { ok: true, pairs: (matchupRowsExisting || []).filter(r => r.entry_id_2).length };
}

// Extracted from inside processHeadToHeadGameweek — must be called AFTER
// applyDueStages, not before. Confirmed as a real bug: when this lived
// inside processHeadToHeadGameweek (which runs before applyDueStages,
// intentionally, per the settlement-before-relegation fix), it snapshotted
// final_value from current_value before that same gameweek's relegation
// had zeroed anyone being cut this round — leaving newly-relegated
// entries with a nonzero final_value they shouldn't have. Calling it
// after relegation instead means it always sees genuinely final numbers.
// A player with status='u' has left the Premier League entirely (not
// just switched clubs — a genuine PL club-to-club transfer just updates
// their team field and their stats keep counting normally, confirmed
// separately). FPL will never generate real stats for them again, so
// their card value would otherwise freeze forever with no way for the
// user to do anything about it — through no fault of their own.
//
// Sells AND buys a real replacement in the same pass — deliberately not
// left as an empty reserved slot for the user to fill themselves. An
// inactive user, one missed week, or simply not checking the app was
// enough to leave a reserved slot sitting open indefinitely, and that
// open window is exactly what let a separate, real accounting bug (in
// applyRelegationStage's survivor recalculation, fixed the same session
// this was rebuilt) silently drop real money if a relegation stage ran
// while it was open. Buying a real replacement immediately removes that
// whole window rather than just tolerating it. Deliberately does NOT
// set last_transfer_gameweek — this is a system action, not a user one,
// and must never consume their own personal weekly transfer. The
// replacement costs nothing (fee waived, matching the manual-fill path)
// and is locked to the same rarity the departed player had — defaults
// to Bronze only if we genuinely never rated them, since there's
// nothing real to lock to in that case.
// Free replacements signed after a gameweek had already started are
// locked for that gameweek (locked_this_gameweek). Once that gameweek has
// been settled and the clock moves on, they play normally again.
async function unlockMidweekReplacements(supabaseAdmin, tournamentId, finishedGw) {
  const { data: entries } = await supabaseAdmin
    .schema('stockmarket').from('tournament_entries')
    .select('id, squad_players').eq('tournament_id', tournamentId);
  for (const e of (entries || [])) {
    const squad = e.squad_players || [];
    if (!squad.some(s => s && s.locked_this_gameweek && s.locked_this_gameweek <= finishedGw)) continue;
    const next = squad.map(s => {
      if (!s || !s.locked_this_gameweek || s.locked_this_gameweek > finishedGw) return s;
      const { locked_this_gameweek, ...rest } = s;
      return rest;
    });
    const { error } = await supabaseAdmin.schema('stockmarket').from('tournament_entries').update({ squad_players: next }).eq('id', e.id);
    if (error) console.error('unlockMidweekReplacements failed for entry', e.id, error.message);
  }
}

async function forceSellDepartedPlayers(supabaseAdmin, masterDb, tournamentId, gameweek) {
  const { data: entries } = await supabaseAdmin
    .schema('stockmarket').from('tournament_entries')
    .select('id, squad_players').eq('tournament_id', tournamentId).eq('relegated', false);
  if (!entries || entries.length === 0) return { forced: 0 };

  const allPlayerIds = new Set();
  entries.forEach(e => (e.squad_players || []).forEach(s => { if (!s.empty && s.player_id) allPlayerIds.add(s.player_id); }));
  if (allPlayerIds.size === 0) return { forced: 0 };

  const { data: statusRows } = await masterDb.from('players').select('id, status, rank_tier').in('id', Array.from(allPlayerIds));
  const departedIds = new Set((statusRows || []).filter(p => p.status === 'u').map(p => p.id));
  if (departedIds.size === 0) return { forced: 0 };
  const tierById = {};
  (statusRows || []).forEach(p => { tierById[p.id] = p.rank_tier; });

  // rank_tier is stored uppercase (GOLD/SILVER/BRONZE); pack_type
  // elsewhere in the app is title-case (Gold/Silver/Bronze) — normalize
  // once here so the lock matches what buy/preview actually compare
  // against.
  const tierToPackType = { GOLD: 'Gold', SILVER: 'Silver', BRONZE: 'Bronze' };

  const { data: config } = await supabaseAdmin
    .schema('stockmarket').from('config')
    .select('*').eq('tournament_id', tournamentId).maybeSingle();
  const { data: clock } = await masterDb.from('master_clock').select('current_gameweek').eq('id', 'current').maybeSingle();
  const currentGW = clock ? clock.current_gameweek : gameweek;

  let forcedCount = 0;
  for (const entry of entries) {
    const squad = entry.squad_players || [];
    let changed = false;
    const stillEmptyNames = [];
    for (let i = 0; i < squad.length; i++) {
      const s = squad[i];
      if (!s.empty && departedIds.has(s.player_id)) {
        const soldValue = s.value || 0;
        const positionKey = POSITION_KEY[s.position] || s.position;
        const departedName = s.name || 'Unknown player';
        const lockedTier = tierToPackType[tierById[s.player_id]] || 'Bronze';
        changed = true;

        const { error: forceSellTxErr } = await supabaseAdmin.schema('stockmarket').from('transactions').insert({
          tournament_id: tournamentId, entry_id: entry.id, gameweek, type: 'force_sell',
          player_id: s.player_id, player_name: departedName, position: positionKey, amount: soldValue
        });
        if (forceSellTxErr) console.error('[force_sell] transaction log insert failed:', forceSellTxErr.message);

        // Real redesign: no longer auto-picks a random replacement.
        // Confirmed as not what was wanted - the user needs to see this
        // happen, understand why, and genuinely choose their own
        // replacement. Always leaves the slot in this reserved, awaiting-
        // replacement state now - the existing pack-purchase flow already
        // correctly handles it for free, locked to this exact tier.
        squad[i] = {
          empty: true, position: positionKey, reserved_value: soldValue,
          force_sold_reason: 'left_premier_league', force_sold_player_name: departedName,
          force_sold_tier: lockedTier
        };
        stillEmptyNames.push(departedName);
      }
    }
    if (changed) {
      const newTotal = await recomputeEntryValue(supabaseAdmin, tournamentId, squad);
      await supabaseAdmin
        .schema('stockmarket').from('tournament_entries')
        .update({ squad_players: squad, current_value: newTotal })
        .eq('id', entry.id);
      forcedCount++;
      await logPlatformEvent(supabaseAdmin, {
        tournament_type: 'stockmarket', tournament_id: tournamentId, gameweek,
        event_type: 'force_sell',
        severity: 'warning',
        message: `GW${gameweek}: ${stillEmptyNames.join(', ')} left the Premier League — slot reserved, entrant needs to pick a free replacement of the same pack tier.`,
        details: { entry_id: entry.id, still_empty: stillEmptyNames }
      });
    }
  }
  return { forced: forcedCount };
}

async function checkAndFinishStockMarketTournament(supabaseAdmin, tournamentId, gameweek) {
  const { data: tournament } = await supabaseAdmin
    .schema('stockmarket').from('tournaments')
    .select('id, end_gameweek, status').eq('id', tournamentId).maybeSingle();
  if (!tournament || tournament.status === 'finished') return;
  if (!tournament.end_gameweek || gameweek < tournament.end_gameweek) return;

  // Atomic claim, same pattern as the other three tournament types —
  // status flips 'live' -> 'finished' in the same UPDATE that checks
  // it's still 'live'. Previously this was a separate SELECT-then-UPDATE,
  // so two simultaneous calls could both pass the check and both run the
  // final_value copy below. Harmless today (copying current_value into
  // final_value is idempotent, not additive), but claiming first removes
  // the race outright instead of relying on that happening to stay true.
  const { data: claimed } = await supabaseAdmin
    .schema('stockmarket').from('tournaments')
    .update({ status: 'finished' })
    .eq('id', tournamentId)
    .eq('status', 'live')
    .select('id')
    .maybeSingle();
  if (!claimed) return; // already finished by another request

  // Lock in the result permanently — every entry's current_value at this
  // exact moment becomes their final_value, regardless of what happens
  // to current_value afterward (there shouldn't be anything, since the
  // tournament is now finished, but this makes the final result an
  // explicit, unambiguous fact rather than "whatever current_value
  // happens to still say if anyone looks later").
  const { data: allFinalEntries } = await supabaseAdmin
    .schema('stockmarket').from('tournament_entries')
    .select('*').eq('tournament_id', tournamentId);
  const finalRows = (allFinalEntries || []).map(e => ({ ...e, final_value: e.current_value }));
  if (finalRows.length > 0) {
    const { error: finalErr } = await supabaseAdmin
      .schema('stockmarket').from('tournament_entries').upsert(finalRows, { onConflict: 'id' });
    if (finalErr) console.error('Batch final_value upsert failed:', finalErr);
  }

  const activeFinal = finalRows.filter(e => !e.relegated);
  const topValue = activeFinal.length > 0 ? Math.max(...activeFinal.map(e => e.final_value || 0)) : 0;

  // Real gap closed here: this whole function already correctly worked
  // out each survivor's real final value and even logged a zero-sum
  // check confirming the numbers were right - it just never actually
  // credited anyone with it. Your own rule, applied exactly as
  // described: every non-relegated entry keeps what they finished
  // with as their payout; anyone relegated earlier gets nothing, since
  // their value was already redistributed away during the tournament.
  const payoutRows = finalRows.map(e => ({ id: e.id, prize_awarded: e.relegated ? 0 : Math.round(e.final_value || 0) }));
  for (const p of payoutRows) {
    await supabaseAdmin.schema('stockmarket').from('tournament_entries')
      .update({ prize_awarded: p.prize_awarded }).eq('id', p.id);
  }
  // The real, currently-circulating pot is just what the active survivors
  // hold — relegated entries correctly sit at £0 now, their value having
  // already been redistributed away in past gameweeks. Summing their
  // historical value_at_relegation on TOP of that double-counts money
  // that's already living inside the survivors' totals — confirmed as a
  // real bug in this exact log message, caught by comparing it against
  // the actual current_value sum (which was correct the whole time).
  const currentPot = activeFinal.reduce((s, e) => s + Math.round(e.final_value || 0), 0);
  const { data: tForFeeCheck } = await supabaseAdmin
    .schema('stockmarket').from('tournaments').select('entry_fee').eq('id', tournamentId).maybeSingle();
  const totalEntryFeesCollected = (tForFeeCheck?.entry_fee || 0) * finalRows.length;
  const zeroSumOk = currentPot === totalEntryFeesCollected;
  await logPlatformEvent(supabaseAdmin, {
    tournament_type: 'stockmarket', tournament_id: tournamentId, gameweek, event_type: 'tournament_finished',
    severity: zeroSumOk ? 'info' : 'error',
    message: zeroSumOk
      ? `Stock Market finished GW${gameweek} — ${activeFinal.length} still active at the end, top value £${(topValue / 100).toFixed(2)}. Final pot in play: £${(currentPot / 100).toFixed(2)}, matches total entry fees collected exactly.`
      : `Stock Market finished GW${gameweek} — pot mismatch: final pot is £${(currentPot / 100).toFixed(2)} but total entry fees collected was £${(totalEntryFeesCollected / 100).toFixed(2)}. Real value has leaked somewhere across the tournament.`,
    details: { active_survivors: activeFinal.length, top_final_value: topValue, current_pot: currentPot, total_entry_fees_collected: totalEntryFeesCollected, zero_sum_ok: zeroSumOk }
  });
}

// ================= RELEGATION STAGES =================
// Up to 8 admin-defined checkpoints per tournament. Each stage names a
// trigger gameweek, how many of the currently-active bottom entries get
// cut, and the cost-per-action multiplier that takes effect from that
// point on. Fully admin-controlled, not auto-computed — see
// frontend/admin.html "Stock Market — Relegation Stages" section.
//
// Finds every configured stage whose trigger_gameweek has arrived and
// hasn't been applied yet, and applies them in stage_number order. Safe
// to call on every page load / status check: each stage is claimed
// atomically (applied flips false -> true in the same update that reads
// it) so two overlapping requests can't double-apply the same stage.
async function applyDueStages(supabaseAdmin, tournamentId, currentGW) {
  const { data: dueStages } = await supabaseAdmin
    .schema('stockmarket').from('tournament_stages')
    .select('*')
    .eq('tournament_id', tournamentId)
    .eq('applied', false)
    .lte('trigger_gameweek', currentGW)
    .order('stage_number', { ascending: true });

  if (!dueStages || dueStages.length === 0) return { ok: true, applied: 0 };

  let appliedCount = 0;
  for (const stage of dueStages) {
    // Atomic claim — only this call proceeds if it's still unapplied.
    const { data: claimed } = await supabaseAdmin
      .schema('stockmarket').from('tournament_stages')
      .update({ applied: true })
      .eq('id', stage.id).eq('applied', false)
      .select('id').maybeSingle();
    if (!claimed) continue;

    await applyRelegationStage(supabaseAdmin, tournamentId, stage, currentGW);
    appliedCount++;
  }
  return { ok: true, applied: appliedCount };
}

// Cuts the bottom `relegate_count` currently-active entries (by current
// portfolio value), pools their total value, and spreads that pot evenly
// across every player slot in every surviving squad — condensing the
// prize pool into fewer players as the tournament progresses. Then bumps
// the tournament's cost_multiplier to this stage's configured value.
async function applyRelegationStage(supabaseAdmin, tournamentId, stage, currentGW) {
  const { data: activeEntries } = await supabaseAdmin
    .schema('stockmarket').from('tournament_entries')
    .select('*')
    .eq('tournament_id', tournamentId).eq('squad_locked', true).eq('relegated', false)
    .order('current_value', { ascending: true })
    .order('id', { ascending: true }); // deterministic tie-breaker — without this, who specifically gets cut among entries tied at the exact boundary value was arbitrary and could differ between runs, rather than consistent and explainable

  if (!activeEntries || activeEntries.length === 0) {
    console.log(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: no active entries, skipping.`);
    return;
  }

  const cutCount = Math.min(Math.max(stage.relegate_count || 0, 0), activeEntries.length);
  if (cutCount === 0) {
    console.log(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: relegate_count is 0, nothing cut.`);
  } else {
    // The configured count is a minimum, not a hard cap. If several
    // entries are genuinely tied at the exact boundary value, arbitrarily
    // picking which of them go — even consistently — isn't fair to
    // whichever ones get unlucky despite an identical real performance
    // to the ones who survive. So the cut extends to include everyone
    // tied with the last entry that would have been cut, even if that
    // means relegating more than the configured number this stage.
    let actualCutCount = cutCount;
    if (cutCount < activeEntries.length) {
      const boundaryValue = activeEntries[cutCount - 1].current_value;
      while (actualCutCount < activeEntries.length && activeEntries[actualCutCount].current_value === boundaryValue) {
        actualCutCount++;
      }
    }
    // Real, urgent fix: confirmed as a live incident - if everyone is
    // still tied at the same value (which genuinely happens right at
    // tournament start, before any real performance differentiation has
    // occurred), the tie-extension above would swallow the entire field,
    // leaving zero survivors and nobody to redistribute the pot to. A
    // relegation stage that cuts everyone defeats its own purpose, so
    // this skips the stage entirely rather than wipe out the whole field.
    if (actualCutCount >= activeEntries.length) {
      console.log(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: tie-extension would cut every active entry (all tied at the same value) - skipping this stage rather than relegate the entire field.`);
      return;
    }
    const relegatedEntries = activeEntries.slice(0, actualCutCount);
    const survivors = activeEntries.slice(actualCutCount);
    if (actualCutCount > cutCount) {
      console.log(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: configured to cut ${cutCount}, but extended to ${actualCutCount} to include everyone tied at the boundary value.`);
    }

    // Pot is calculated from who SHOULD be cut, not from write confirmation
    // — this makes the redistribution correct and final immediately,
    // regardless of whether the zeroing writes below succeed first try.
    const pot = relegatedEntries.reduce((s, e) => s + Math.round(e.current_value || 0), 0);

    if (pot > 0 && survivors.length > 0) {
      // Every non-empty player slot across every surviving squad gets an
      // equal share, pence-exact (remainder handed to the first few slots).
      const slotRefs = [];
      const squadCopies = {};
      survivors.forEach(e => {
        squadCopies[e.id] = (e.squad_players || []).map(p => ({ ...p }));
        squadCopies[e.id].forEach((p, idx) => { if (!p.empty) slotRefs.push({ entryId: e.id, idx }); });
      });

      if (slotRefs.length > 0) {
        const base = Math.floor(pot / slotRefs.length);
        const remainder = pot - base * slotRefs.length;
        slotRefs.forEach((ref, i) => {
          const amount = base + (i < remainder ? 1 : 0);
          const slot = squadCopies[ref.entryId][ref.idx];
          slot.value = Math.round((slot.value || 0) + amount);
        });

        const survivorUpdateRows = survivors.map(e => {
          const squad = squadCopies[e.id];
          const newTotal = Math.round(squad.reduce((s, p) => s + (p.empty ? (p.reserved_value || 0) : (p.value || 0)), 0));
          return { ...e, squad_players: squad, current_value: newTotal };
        });
        // One batch upsert — genuinely atomic as a single request.
        const { error: survErr } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries').upsert(survivorUpdateRows, { onConflict: 'id' });
        if (survErr) console.error(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: pot redistribution to survivors failed:`, survErr);
      }
    }

    if (relegatedEntries.length > 0) {
      // current_value must be zeroed for real zero-sum pot accounting —
      // their whole value was JUST redistributed to survivors above, so
      // leaving it un-zeroed here would double-count it. value_at_relegation
      // preserves their real final number for display, so the leaderboard
      // can still show their actual gain/loss.
      //
      // Confirmed as a real, live bug once already: a write silently
      // failed for 2 of 6 entries here, and because nothing rechecked the
      // actual persisted state afterward, their un-zeroed value sat there
      // permanently while their share had already been given away —
      // inflating the total pot by exactly their combined value. A write
      // call not returning an error isn't proof it landed, so this now
      // re-reads the real database state afterward and keeps retrying
      // any straggler until it's genuinely confirmed relegated, rather
      // than trusting the first attempt.
      const relegateWrite = async (e) => supabaseAdmin
        .schema('stockmarket').from('tournament_entries')
        .update({ relegated: true, relegated_at_gameweek: currentGW, value_at_relegation: e.current_value, current_value: 0 })
        .eq('id', e.id);

      for (const e of relegatedEntries) {
        const { error } = await relegateWrite(e);
        if (error) console.error(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: initial relegate write failed for entry ${e.id}, will verify and retry:`, error);
      }

      const relegatedIds = relegatedEntries.map(e => e.id);
      const byId = {};
      relegatedEntries.forEach(e => { byId[e.id] = e; });

      const MAX_ATTEMPTS = 4;
      let finalStillMissing = [];
      let attemptsUsed = 1;
      let stragglersEverFound = false;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        attemptsUsed = attempt;
        // Don't trust the write call's lack of an error — read the real
        // persisted state back to find out who is GENUINELY still not
        // relegated, and only retry those specific stragglers.
        const { data: verifyRows } = await supabaseAdmin
          .schema('stockmarket').from('tournament_entries')
          .select('id, relegated').in('id', relegatedIds);
        const stillMissing = (verifyRows || []).filter(r => !r.relegated).map(r => r.id);
        finalStillMissing = stillMissing;

        if (stillMissing.length === 0) {
          if (attempt > 1) console.log(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: all stragglers confirmed relegated after ${attempt} attempt(s).`);
          break;
        }

        stragglersEverFound = true;
        console.error(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: attempt ${attempt}/${MAX_ATTEMPTS} — ${stillMissing.length} entr${stillMissing.length === 1 ? 'y' : 'ies'} still not relegated (${JSON.stringify(stillMissing)}). ${attempt < MAX_ATTEMPTS ? 'Retrying.' : 'OUT OF RETRIES — needs manual review immediately, their share was already redistributed to survivors.'}`);

        if (attempt === MAX_ATTEMPTS) break;
        await new Promise(r => setTimeout(r, 500 * attempt)); // brief backoff between attempts
        for (const id of stillMissing) {
          const { error } = await relegateWrite(byId[id]);
          if (error) console.error(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: retry write failed for entry ${id}:`, error);
        }
      }

      if (finalStillMissing.length > 0) {
        await logPlatformEvent(supabaseAdmin, {
          tournament_type: 'stockmarket', tournament_id: tournamentId, gameweek: currentGW, event_type: 'relegation_incomplete', severity: 'error',
          message: `GW${currentGW} relegation (stage ${stage.stage_number}): ${finalStillMissing.length} of ${relegatedEntries.length} entries STILL not confirmed relegated after ${MAX_ATTEMPTS} attempts. Their share was already given to survivors — needs manual fixing now, this will not self-heal.`,
          details: { still_missing_entry_ids: finalStillMissing, total_to_relegate: relegatedEntries.length, pot, attempts_used: attemptsUsed }
        });
      } else {
        await logPlatformEvent(supabaseAdmin, {
          tournament_type: 'stockmarket', tournament_id: tournamentId, gameweek: currentGW, event_type: 'relegation_applied',
          message: stragglersEverFound
            ? `GW${currentGW} relegation (stage ${stage.stage_number}): ${relegatedEntries.length} entries cut, £${(pot / 100).toFixed(2)} pot spread across ${survivors.length} survivors. Needed ${attemptsUsed} attempts — the retry safety net genuinely caught a straggler here, not a clean first try.`
            : `GW${currentGW} relegation (stage ${stage.stage_number}): ${relegatedEntries.length} entries cut, £${(pot / 100).toFixed(2)} pot spread across ${survivors.length} survivors. Clean on the first attempt, no retries needed.`,
          details: { relegated_count: relegatedEntries.length, pot, survivor_count: survivors.length, attempts_used: attemptsUsed, needed_retry: stragglersEverFound }
        });
      }
    }

    console.log(`[Relegation] Stage ${stage.stage_number} for ${tournamentId}: relegated ${relegatedEntries.length}, pot spread across ${survivors.length} survivors.`);

    // Real zero-sum audit — the check the dead processStockMarketGameweek
    // function was always supposed to provide but never actually ran.
    // Confirms the WHOLE tournament's pot, not just this stage's math, is
    // exactly where it should be right now.
    const { data: allEntriesNow } = await supabaseAdmin
      .schema('stockmarket').from('tournament_entries')
      .select('current_value').eq('tournament_id', tournamentId);
    const { data: tForAudit } = await supabaseAdmin
      .schema('stockmarket').from('tournaments')
      .select('entry_fee').eq('id', tournamentId).maybeSingle();
    const actualTotal = (allEntriesNow || []).reduce((s, e) => s + Math.round(e.current_value || 0), 0);
    const { count: totalEntryCount } = await supabaseAdmin
      .schema('stockmarket').from('tournament_entries')
      .select('id', { count: 'exact', head: true }).eq('tournament_id', tournamentId);
    const expectedPot = (tForAudit?.entry_fee || 0) * (totalEntryCount || 0);
    const drift = actualTotal - expectedPot;
    if (drift !== 0) {
      await logPlatformEvent(supabaseAdmin, {
        tournament_type: 'stockmarket', tournament_id: tournamentId, gameweek: currentGW, event_type: 'zero_sum_drift', severity: 'error',
        message: `GW${currentGW} zero-sum check FAILED after stage ${stage.stage_number}: pot should be £${(expectedPot / 100).toFixed(2)} but is actually £${(actualTotal / 100).toFixed(2)} (drift £${(drift / 100).toFixed(2)}). Real value has leaked somewhere.`,
        details: { expected_pot: expectedPot, actual_total: actualTotal, drift }
      });
    }
  }



  if (stage.cost_multiplier) {
    await supabaseAdmin.schema('stockmarket').from('tournaments')
      .update({ cost_multiplier: stage.cost_multiplier })
      .eq('id', tournamentId);
  }
}

// Predictions/LMS/Fantasy start 'live' immediately at creation (see the
// 'create' action) and Stock Market has its own dedicated transition
// (initializeStockMarket). Champions League and Darts both start
// 'upcoming' with a real entry window but - confirmed by searching the
// whole file - never had ANY code that flips them to 'live' once
// closes_at passes. Real, confirmed gap: a CL tournament whose deadline
// passed hours ago was still showing 'upcoming' in the database,
// meaning it kept appearing in the hub's Registering section
// indefinitely. This doesn't gate any real game logic (pick-locking
// checks real match kickoff times directly, not this field), so it's
// safe to self-heal opportunistically here rather than needing its own
// cron/poll: whichever request notices the deadline has passed just
// fixes it. The UPDATE's WHERE clause is the atomic claim, same pattern
// as initializeStockMarket, so two near-simultaneous callers can't both
// "win".
// ---- Darts helpers ----
// Valid winning scores for a darts round. A tournament can set its own
// "first to N legs" per round in round_formats (the Grand Slam, which is
// played in legs: e.g. {"3":16} = Quarter-Finals first to 16, so 16-0 ...
// 16-15). With no round_formats, the World Grand Prix set format applies
// (Quarter-Finals 3-x, Semi-Finals 5-x, Final 6-x). null = no score asked.
const DARTS_WGP_SCORES = {
  3: ['3-0', '3-1', '3-2'],
  4: ['5-0', '5-1', '5-2', '5-3', '5-4'],
  5: ['6-0', '6-1', '6-2', '6-3', '6-4', '6-5']
};
function dartsValidScores(tournament, round) {
  const fmt = tournament && tournament.round_formats;
  if (fmt && typeof fmt === 'object') {
    const n = parseInt(fmt[round] ?? fmt[String(round)], 10);
    if (!n || n < 1) return null;
    return Array.from({ length: n }, (_, i) => `${n}-${i}`);
  }
  return DARTS_WGP_SCORES[round] || null;
}
// ---- Grand Slam of Darts (2026 format) ----
// 16 groups of three, every player plays the other two (first to 5 legs);
// only the group winner reaches Round Two. Group picks: 2 pts for the
// winner, +3 for the exact score. Knockout picks (round by round): the
// round's points for the winner and the same again for the exact score.
const DARTS_GS_GROUP_FIRST_TO = 5;
const DARTS_GS_GROUP_WIN_PTS = 2;
const DARTS_GS_GROUP_SCORE_PTS = 3;
const DARTS_GS_KO_ROUNDS = [2, 3, 4, 5];
const DARTS_GS_KO_MATCHES = { 2: 8, 3: 4, 4: 2, 5: 1 };
const DARTS_GS_KO_PTS = { 2: 3, 3: 5, 4: 8, 5: 13 };
const DARTS_GS_KO_NAMES = { 2: 'Round Two', 3: 'Quarter-Finals', 4: 'Semi-Finals', 5: 'Final' };
// When a knockout round's picks close: tournaments.round_closes_at = { "2": iso, "3": iso, ... }
function dartsGsRoundClosesAt(tournament, round) {
  const v = tournament && tournament.round_closes_at && tournament.round_closes_at[String(round)];
  const d = v ? new Date(v) : null;
  return d && !isNaN(d.getTime()) ? d : null;
}
function dartsGsGroupScores(tournament) {
  const n = parseInt(tournament && tournament.round_formats && tournament.round_formats.group, 10) || DARTS_GS_GROUP_FIRST_TO;
  return Array.from({ length: n }, (_, i) => `${n}-${i}`);
}
function dartsGsGroupPickPoints(pred, gm) {
  if (!gm || gm.status !== 'finished' || !gm.winner_id) return null;
  if (pred.predicted_winner_id !== gm.winner_id) return 0;
  const w = gm.winner_id === gm.player1_id ? gm.player1_legs : gm.player2_legs;
  const l = gm.winner_id === gm.player1_id ? gm.player2_legs : gm.player1_legs;
  return DARTS_GS_GROUP_WIN_PTS + (pred.predicted_score === `${w}-${l}` ? DARTS_GS_GROUP_SCORE_PTS : 0);
}
// Group table once all three matches are in: wins, then leg difference,
// then legs won. decided = false when the top two still can't be split.
function dartsGsGroupStanding(groupMatches) {
  if (!groupMatches || groupMatches.length !== 3 || groupMatches.some(m => m.status !== 'finished' || !m.winner_id)) return null;
  const st = {};
  const add = (id, legsFor, legsAgainst, won) => {
    st[id] = st[id] || { id, wins: 0, legsFor: 0, legsAgainst: 0 };
    st[id].legsFor += legsFor || 0; st[id].legsAgainst += legsAgainst || 0; if (won) st[id].wins++;
  };
  groupMatches.forEach(m => {
    add(m.player1_id, m.player1_legs, m.player2_legs, m.winner_id === m.player1_id);
    add(m.player2_id, m.player2_legs, m.player1_legs, m.winner_id === m.player2_id);
  });
  const rows = Object.values(st);
  const key = r => [r.wins, r.legsFor - r.legsAgainst, r.legsFor];
  const cmp = (a, b) => { const x = key(a), y = key(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; };
  rows.sort(cmp);
  return { order: rows.map(r => r.id), table: rows, decided: rows.length === 3 && cmp(rows[0], rows[1]) !== 0 };
}
// Group days follow Saturday (the day group picks close): Sunday for the
// Saturday loser, then Monday (Groups A-H) or Tuesday (I-P) at 19:00 for
// the Saturday winner. Sunday's session (13:00 / 19:30) isn't known until
// the PDC's order of play.
function dartsGsGroupDays(tournament, letter) {
  if (!tournament || !tournament.closes_at) return {};
  const sat = new Date(tournament.closes_at);
  const day = n => new Date(sat.getTime() + n * 86400000).toLocaleDateString('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
  const late = String(letter) <= 'H' ? 2 : 3;
  return { sunday: `${day(1)} (time TBC)`, later: `${day(late)} 19:00` };
}
// Round Two slot for a group: A and B meet in match 1, C and D in match 2 ...
function dartsGsSlotFor(letter) {
  const gi = String(letter).charCodeAt(0) - 65;
  return { match_number: Math.floor(gi / 2) + 1, field: gi % 2 === 0 ? 'player1_id' : 'player2_id' };
}
async function dartsGsGroupSlot(supabaseAdmin, tournament_id, letter) {
  const { match_number, field } = dartsGsSlotFor(letter);
  const { data: m } = await supabaseAdmin.schema('darts').from('matches').select('*').eq('tournament_id', tournament_id).eq('round', 2).eq('match_number', match_number).maybeSingle();
  return { current: m ? m[field] : null, finished: !!(m && m.status === 'finished') };
}
async function dartsGsKoPicksExist(supabaseAdmin, tournament_id) {
  const { data: entries } = await supabaseAdmin.schema('darts').from('tournament_entries').select('id').eq('tournament_id', tournament_id);
  const ids = (entries || []).map(e => e.id);
  if (!ids.length) return false;
  const { data: any } = await supabaseAdmin.schema('darts').from('predictions').select('id').in('entry_id', ids).gte('round', 2).limit(1);
  return !!(any && any.length);
}
// order = [winner, 2nd, 3rd] player ids, or null to clear the group's finish.
async function dartsGsPlaceGroupWinner(supabaseAdmin, tournament_id, letter, order) {
  const { data: ps } = await supabaseAdmin.schema('darts').from('players').select('id').eq('tournament_id', tournament_id).eq('group_letter', letter);
  for (const p of (ps || [])) {
    const pos = order ? order.indexOf(p.id) + 1 : 0;
    await supabaseAdmin.schema('darts').from('players').update({ group_position: pos > 0 ? pos : null }).eq('id', p.id);
  }
  const { match_number, field } = dartsGsSlotFor(letter);
  await supabaseAdmin.schema('darts').from('matches').update({ [field]: order ? order[0] : null })
    .eq('tournament_id', tournament_id).eq('round', 2).eq('match_number', match_number);
}

// ---- World Darts Championship (bracket_type 'world_champs') ----
// 128 players, 7 rounds in fixed bracket order (64/32/16/8/4/2/1 matches).
// Rounds 1-4 (down to the last 8) are a Pick-a-Team game: before entries close
// each entry picks 8 players - one from each of the 8 groups of 16 in the draw
// (Round 1 matches 1-8 = Group 1, 9-16 = Group 2 ...) so no two of them can meet
// before the quarter-finals: 2 gold (seeds 1-16), 2 silver (seeds 17-32) and
// 4 bronze (unseeded). Any one is captain: gold +1 per win, silver +2 per win,
// bronze double. Team points per win: R1 2, R2 3, R3 4, Last 16 6
// (darts.wc_team_points).
// Quarter-finals, semi-finals and Final: winner + exact sets score picks, each
// round opening once all its players are known and locking at its deadline
// (round_closes_at, or matches.lock_at for one match).
// Results go through darts.wc_set_result (scores, totals, next round, prize).
const DARTS_WC_NAMES = { 1: 'Round 1', 2: 'Round 2', 3: 'Round 3', 4: 'Last 16', 5: 'Quarter-Finals', 6: 'Semi-Finals', 7: 'Final' };
const DARTS_WC_PICK_ROUNDS = [5, 6, 7];
const DARTS_WC_TEAM_PTS = { 1: 2, 2: 3, 3: 4, 4: 6 };
const DARTS_WC_TIER_COUNT = { gold: 2, silver: 2, bronze: 4 };
function dartsWcTier(seed) { return seed >= 1 && seed <= 16 ? 'gold' : seed >= 17 && seed <= 32 ? 'silver' : 'bronze'; }
function dartsWcCaptainPts(seed, base) { const t = dartsWcTier(seed); return t === 'gold' ? base + 1 : t === 'silver' ? base + 2 : base * 2; }
function dartsWcSectionOf(r1MatchNumber) { return Math.ceil(r1MatchNumber / 8); }
function dartsWcLockAt(tournament, m) {
  const d = m && m.lock_at ? new Date(m.lock_at) : dartsGsRoundClosesAt(tournament, m && m.round);
  return d && !isNaN(d.getTime()) ? d : null;
}
function dartsWcLocked(tournament, m, now) {
  if (!m || tournament.status === 'finished' || m.status === 'finished') return true;
  const at = dartsWcLockAt(tournament, m);
  return !!(at && (now || Date.now()) >= at.getTime());
}

async function promoteIfDeadlinePassed(supabaseAdmin, schemaName, tournament) {
  if (!tournament || tournament.status !== 'upcoming' || !tournament.closes_at) return tournament;
  if (new Date(tournament.closes_at).getTime() > Date.now()) return tournament;
  const { data: updated } = await supabaseAdmin
    .schema(schemaName).from('tournaments')
    .update({ status: 'live' })
    .eq('id', tournament.id)
    .eq('status', 'upcoming')
    .select('*')
    .maybeSingle();
  return updated || { ...tournament, status: 'live' };
}

// Same self-healing idea as promoteIfDeadlinePassed above, but for the
// three football types that now get a genuine 'upcoming' phase when
// created for a future gameweek (see the 'create' action). Real bug
// fixed here, confirmed directly against the real calendar: this used
// to promote to 'live' the moment the shared gameweek NUMBER reached
// the tournament's start gameweek - but the clock correctly advances
// to the next gameweek number as soon as the previous one's matches
// finish, which can be nearly three weeks before that next gameweek's
// own matches actually kick off (an international break, for
// instance). A GW6 tournament doesn't genuinely start until GW6's real
// first match does, not just when the clock's number reaches 6. Now
// checks the real earliest kickoff time for that gameweek from the
// matches table, the same real-deadline lookup already used for the
// registering card's own "Starts" date, rather than trusting the
// gameweek number alone.
async function promoteIfGameweekReached(supabaseAdmin, masterDb, schemaName, tournament, currentGw) {
  if (!tournament || tournament.status !== 'upcoming' || currentGw === null || currentGw === undefined) return tournament;
  if (tournament.gameweek > currentGw) return tournament;
  try {
    const { data: gwMatches } = await masterDb.from('matches').select('kickoff_time').eq('gameweek', tournament.gameweek);
    const kickoffs = (gwMatches || []).map(m => m.kickoff_time).filter(Boolean).sort();
    if (kickoffs[0] && Date.now() < new Date(kickoffs[0]).getTime()) return tournament;
  } catch (e) {
    console.error(`promoteIfGameweekReached: failed to check real kickoff for GW${tournament.gameweek}, not promoting:`, e);
    return tournament; // fail safe - don't promote if the real check itself couldn't run
  }
  const { data: updated } = await supabaseAdmin
    .schema(schemaName).from('tournaments')
    .update({ status: 'live' })
    .eq('id', tournament.id)
    .eq('status', 'upcoming')
    .select('*')
    .maybeSingle();
  return updated || { ...tournament, status: 'live' };
}

const PAYMENT_SCHEMAS = ['predictions', 'lms', 'fantasy', 'stockmarket', 'darts', 'champions_league'];

// Player names / photos for a list of ids, 100 at a time. One request with
// hundreds of ids (e.g. 200 players in a tournament) makes the web address
// too long and fails. Same { data, error } shape as a normal query.
async function usersByIds(supabaseAdmin, ids, cols) {
  const list = [...new Set((ids || []).filter(Boolean))];
  const rows = [];
  for (let i = 0; i < list.length; i += 100) {
    const { data, error } = await supabaseAdmin.from('users').select(cols).in('id', list.slice(i, i + 100));
    if (error) return { data: rows.length ? rows : null, error };
    rows.push(...(data || []));
  }
  return { data: rows, error: null };
}

// Every row a query matches, 1,000 at a time (the most one request returns),
// ordered by id so nothing is skipped or repeated. Same { data, error } shape.
async function readAllRowsT(makeQuery) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await makeQuery().order('id', { ascending: true }).range(from, from + 999);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < 1000) return { data: rows, error: null };
  }
}

// Bank details users pay entry fees into. Only ever sent to logged-in
// users via the wallet endpoint, never baked into public page HTML.
const PAYMENT_BANK_DETAILS = {
  account_name: 'Mr M A Goulding',
  sort_code: '11-00-16',
  account_number: '00377734'
};

// Payment due dates ("pay by") for every tournament across every schema,
// keyed `${schema}:${id}`. Used to flag owed entry fees as overdue.
async function loadPaymentDueDates(supabaseAdmin) {
  const map = {};
  for (const schema of PAYMENT_SCHEMAS) {
    const { data } = await supabaseAdmin.schema(schema).from('tournaments').select('id, name, payment_due_date');
    (data || []).forEach(t => { map[`${schema}:${t.id}`] = { name: t.name, due: t.payment_due_date || null }; });
  }
  return map;
}

// Today's date in UK time as YYYY-MM-DD. A fee is overdue the day
// AFTER its due date, so "pay by 17 Oct" is fine all of the 17th.
function ukToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
}

async function computeUserTournamentDues(supabaseAdmin, userId) {
  let allEntries = [];
  for (const schema of PAYMENT_SCHEMAS) {
    const { data: entries } = await supabaseAdmin
      .schema(schema).from('tournament_entries')
      .select('id, tournament_id, entered_at').eq('user_id', userId);
    if (!entries || entries.length === 0) continue;

    const tournamentIds = [...new Set(entries.map(e => e.tournament_id))];
    // is_test only exists on stockmarket - that's the one game type
    // where entry_fee does double duty as the in-game draft budget, not
    // purely a real-money charge (confirmed: a real "Free EntryTesting
    // Stoxk" tournament has entry_fee=3000 for the squad-value mechanic
    // to work correctly, with is_test=true meaning the wallet was never
    // actually charged for it - treating that £30 as real money owed
    // would be a real, confirmed mistake).
    const selectCols = schema === 'stockmarket' ? 'id, name, entry_fee, status, is_test' : 'id, name, entry_fee, status';
    const { data: tournaments } = await supabaseAdmin
      .schema(schema).from('tournaments')
      .select(selectCols).in('id', tournamentIds);
    const tMap = {};
    (tournaments || []).forEach(t => { tMap[t.id] = t; });

    entries.forEach(e => {
      const t = tMap[e.tournament_id];
      if (!t) return; // entry with no matching tournament row - skip, nothing to charge
      const isTest = schema === 'stockmarket' && t.is_test === true;
      allEntries.push({
        tournament_type: schema,
        tournament_id: e.tournament_id,
        tournament_name: t.name,
        tournament_status: t.status,
        entry_fee: isTest ? 0 : (t.entry_fee || 0),
        is_test: isTest,
        entered_at: e.entered_at
      });
    });
  }

  const { data: allTx } = await supabaseAdmin
    .from('wallet_transactions')
    .select('type, amount, tournament_type, tournament_id')
    .eq('user_id', userId);

  return allocateTournamentDues(allEntries, allTx || []);
}

// The paid / owed allocation itself, shared by the one-user version above
// and the all-users version below so both always give the same answer.
function allocateTournamentDues(allEntries, allTx) {
  // Oldest first, so unallocated legacy credit is applied to whichever
  // entry actually came first - a real, defensible ordering rather than
  // an arbitrary one.
  allEntries.sort((a, b) => new Date(a.entered_at) - new Date(b.entered_at));

  const scopedPaidByTournament = {};
  let legacyGeneralCredit = 0;
  (allTx || []).forEach(t => {
    if (t.type !== 'payment') return;
    if (t.tournament_id) {
      scopedPaidByTournament[t.tournament_id] = (scopedPaidByTournament[t.tournament_id] || 0) + Math.abs(t.amount);
    } else {
      legacyGeneralCredit += Math.abs(t.amount);
    }
  });

  return allEntries.map(e => {
    const fee = e.entry_fee;
    const scopedPaid = scopedPaidByTournament[e.tournament_id] || 0;
    let remaining = Math.max(0, fee - scopedPaid);
    let coveredBy = scopedPaid >= fee ? 'scoped' : null;

    if (remaining > 0 && legacyGeneralCredit >= remaining) {
      legacyGeneralCredit -= remaining;
      remaining = 0;
      coveredBy = 'legacy';
    }

    return {
      ...e,
      paid: scopedPaid,
      covered: remaining === 0,
      covered_by: coveredBy,
      outstanding: remaining
    };
  });
}

// Same dues as computeUserTournamentDues, for many users at once. The
// admin "Who Owes What" list used to run that one user at a time - about
// 13 database calls per user, one after another - which got slow enough
// with every new tournament that the request timed out and the list sat
// on "Loading...". This reads each table once (in pages of 1,000) and then
// applies exactly the same allocation per user. Throws on a database error
// rather than quietly showing someone as owing nothing.
async function computeTournamentDuesForUsers(supabaseAdmin, userIds) {
  const readAll = async (makeQuery) => {
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await makeQuery().order('id', { ascending: true }).range(from, from + 999);
      if (error) throw new Error(error.message);
      rows.push(...(data || []));
      if (!data || data.length < 1000) return rows;
    }
  };
  const wanted = new Set(userIds);
  const [entriesBySchema, tournamentsBySchema, payments] = await Promise.all([
    Promise.all(PAYMENT_SCHEMAS.map(schema => readAll(() => supabaseAdmin.schema(schema).from('tournament_entries').select('id, user_id, tournament_id, entered_at')))),
    Promise.all(PAYMENT_SCHEMAS.map(schema => readAll(() => supabaseAdmin.schema(schema).from('tournaments').select(schema === 'stockmarket' ? 'id, name, entry_fee, status, is_test' : 'id, name, entry_fee, status')))),
    readAll(() => supabaseAdmin.from('wallet_transactions').select('id, user_id, type, amount, tournament_type, tournament_id').eq('type', 'payment'))
  ]);

  const entriesByUser = {};
  PAYMENT_SCHEMAS.forEach((schema, i) => {
    const tMap = {};
    tournamentsBySchema[i].forEach(t => { tMap[t.id] = t; });
    entriesBySchema[i].forEach(e => {
      if (!wanted.has(e.user_id)) return;
      const t = tMap[e.tournament_id];
      if (!t) return; // entry with no matching tournament row - skip, nothing to charge
      const isTest = schema === 'stockmarket' && t.is_test === true;
      (entriesByUser[e.user_id] = entriesByUser[e.user_id] || []).push({
        tournament_type: schema,
        tournament_id: e.tournament_id,
        tournament_name: t.name,
        tournament_status: t.status,
        entry_fee: isTest ? 0 : (t.entry_fee || 0),
        is_test: isTest,
        entered_at: e.entered_at
      });
    });
  });
  const txByUser = {};
  payments.forEach(t => { if (wanted.has(t.user_id)) (txByUser[t.user_id] = txByUser[t.user_id] || []).push(t); });

  const out = {};
  userIds.forEach(uid => { out[uid] = allocateTournamentDues(entriesByUser[uid] || [], txByUser[uid] || []); });
  return out;
}

function packPriceFor(config, rarity) {
  const defaults = { Bronze: 200, Silver: 400, Gold: 600 };
  const configKey = { Bronze: 'pack_price_bronze', Silver: 'pack_price_silver', Gold: 'pack_price_gold' }[rarity];
  return (config && config[configKey]) || defaults[rarity] || defaults.Bronze;
}

function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function getMaxCopiesAllowed(supabaseAdmin, tournamentId, config) {
  const { count } = await supabaseAdmin
    .schema('stockmarket').from('tournament_entries')
    .select('id', { count: 'exact', head: true })
    .eq('tournament_id', tournamentId);
  const divisor = (config && config.max_copies_divisor) || 4;
  return Math.max(1, Math.floor((count || 0) / divisor));
}

const FPL_PHOTO_URL = 'https://resources.premierleague.com/premierleague/photos/players/250x250/p';

// Shared by both the admin-triggered and poll-triggered sync actions.
// `allowDebounce` is only true for the poll path — if this gameweek was
// already synced in the last 90 seconds, skip re-fetching from FPL
// entirely. Without this, every user with a page open polls independently
// every 2 minutes, so 20 concurrent users could mean 20 near-simultaneous
// FPL fetches for the exact same data. The admin's manual "sync now"
// button always forces a real fetch, since that's a deliberate one-off
// action, not a background tick.
// The real transfer deadline: the first kickoff of the gameweek AFTER
// currentGW. Shared by the popup endpoint and both sell/buy enforcement
// checks below, so there's exactly one source of truth for this time —
// no risk of the displayed deadline and the enforced one ever disagreeing.
// Admin test tool: fabricates a believable result + player stats for a
// real gameweek's real fixtures, all consistent with each other (a
// player's clean sheet / goals conceded always matches their own team's
// fake scoreline for that same match — nothing here is independently
// randomized in a way that could contradict itself).
// Standard FPL scoring rules — used to compute Fantasy's points from the
// same raw player_gameweek_stats every other tournament reads, so Fantasy
// becomes testable through the same mechanism as everything else. This
// doesn't change how Fantasy reads data in real production (still
// players.total_points/event_points) — it's what WRITES into those
// fields when a gameweek is marked finished during testing, standing in
// for what FPL's own live feed would eventually provide for real.
// Deliberately doesn't attempt bonus points (BPS) — those depend on
// FPL's own proprietary in-match algorithm, not reconstructable from
// basic stats, and aren't needed for testing the tournament mechanics.
function computeStandardFplPoints(elementType, stats) {
  const mins = stats.minutes || 0;
  let pts = 0;
  if (mins >= 60) pts += 2;
  else if (mins > 0) pts += 1;

  const goalPts = { 1: 6, 2: 6, 3: 5, 4: 4 }[elementType] || 4;
  pts += (stats.goals_scored || 0) * goalPts;
  pts += (stats.assists || 0) * 3;

  if ((elementType === 1 || elementType === 2) && mins >= 60 && (stats.goals_conceded || 0) === 0) pts += 4;
  else if (elementType === 3 && mins >= 60 && (stats.goals_conceded || 0) === 0) pts += 1;

  if (elementType === 1 || elementType === 2) {
    pts -= Math.floor((stats.goals_conceded || 0) / 2);
  }
  if (elementType === 1) {
    pts += Math.floor((stats.saves || 0) / 3);
  }

  pts -= (stats.yellow_cards || 0) * 1;
  pts -= (stats.red_cards || 0) * 3;

  return pts;
}

// Fires once a gameweek's matches are ALL finished — the actual "week is
// completely done" moment. Runs the real settlement functions for Stock
// Market and LMS (same functions production uses), and writes Fantasy's
// final points from whatever player_gameweek_stats exists for the
// gameweek (see computeStandardFplPoints above). Safe to call repeatedly;
// every step underneath is itself idempotent.
async function finalizeGameweekIfComplete(masterDb, supabaseAdmin, gameweek) {
  const { data: gwMatches } = await masterDb
    .from('matches')
    .select('home_team, away_team, home_score, away_score, status, kickoff_time')
    .eq('gameweek', gameweek);

  const allFinished = gwMatches && gwMatches.length > 0 && gwMatches.every(m => m.status === 'finished');
  if (!allFinished) {
    return { fired: false, reason: 'not all matches in this gameweek are finished yet' };
  }

  const result = { fired: true, stock_market_tournaments_settled: 0, lms_tournaments_settled: 0 };

  // Force a genuinely fresh FPL pull right before Fantasy's one-shot
  // lock-in — don't trust whatever's already in players.event_points
  // from earlier in the same poll cycle. Confirmed as a real risk by
  // external audit: the automatic poll sequence can trigger this
  // settlement chain (via live-scores) BEFORE that same cycle's
  // sync-players call has refreshed real FPL data — and since this
  // lock-in only ever fires once per gameweek (atomic claim below),
  // a stale or FPL-provisional value locked in this way would never
  // be revisited. Failure here is logged but non-fatal — Stock Market
  // and LMS settlement below don't depend on this and should still run.
  try {
    const { syncPlayersFromFPL } = require('./sync-players.js');
    const syncResult = await syncPlayersFromFPL(masterDb, { force: true });
    if (syncResult.skipped) {
      console.log(`[finalizeGameweekIfComplete] GW${gameweek}: forced player sync skipped (${syncResult.reason}) — proceeding with whatever's already synced.`);
    }
  } catch (syncErr) {
    console.error(`[finalizeGameweekIfComplete] GW${gameweek}: forced player sync before Fantasy lock-in failed — proceeding with existing data, may be stale:`, syncErr);
    await logPlatformEvent(supabaseAdmin, {
      tournament_type: 'fantasy', gameweek, event_type: 'error', severity: 'warning',
      message: `GW${gameweek}: couldn't force a fresh FPL player sync before locking in Fantasy scores — settled using whatever data was already there, which may be stale or provisional.`,
      details: { error: syncErr.message }
    });
  }

  // Same reasoning as the Advance Gameweek path — this used to only fire
  // on an incidental Fantasy Manager page visit, easy to miss entirely.
  // Idempotent (checks if already snapshotted), so firing it here too
  // alongside the Advance Gameweek path is safe, not a double-write.
  await snapshotGameweekIfNeeded(masterDb, gameweek);
  await settleFantasyGameweekScores(masterDb, supabaseAdmin, gameweek);
  await checkAndFinishSeasonTournament(supabaseAdmin, masterDb, 'fantasy', gameweek);

  const { data: liveStockMarkets } = await supabaseAdmin
    .schema('stockmarket').from('tournaments').select('id').eq('status', 'live');
  for (const t of (liveStockMarkets || [])) {
    await ensureMatchupsForGameweek(supabaseAdmin, t.id, gameweek);
    // Settlement before relegation - same fix as the other two call
    // sites, so everyone gets genuine credit for this gameweek's real
    // performance before the bottom N get cut using their true value.
    await processHeadToHeadGameweek(supabaseAdmin, masterDb, t.id, gameweek);
    await applyDueStages(supabaseAdmin, t.id, gameweek);
    await checkAndFinishStockMarketTournament(supabaseAdmin, t.id, gameweek);
    result.stock_market_tournaments_settled++;
  }

  const { data: liveLms } = await supabaseAdmin
    .schema('lms').from('tournaments').select('id').eq('status', 'live');
  for (const t of (liveLms || [])) {
    await finalizeLmsRoundIfComplete(supabaseAdmin, t.id, gameweek);
    result.lms_tournaments_settled++;
  }

  return result;
}

// Fantasy — unlike Stock Market/LMS (which genuinely need the whole
// gameweek's result to settle a head-to-head or an elimination), real FPL
// itself shows provisional points updating live as each match happens —
// so this deliberately isn't gated on the whole gameweek being finished.
// It recomputes standard FPL points from whatever player_gameweek_stats
// currently exists (players who haven't played yet just score 0, same as
// real live FPL), and writes into players.event_points/total_points, the
// same fields Fantasy always reads.
//
// Made idempotent so calling it repeatedly through a gameweek (as more
// matches finish) doesn't compound: total_points is adjusted by removing
// whatever this same function last credited for event_points before
// adding the freshly computed value, rather than just adding on top each
// time. This is correct for updates within a single gameweek; carrying
// the right baseline forward across a gameweek transition would need
// bookkeeping this doesn't yet have — fine for now, since it's the same
// gap real production doesn't have to worry about (FPL's own feed just
// tells us the true total_points directly each sync, so nothing here
// mutates incrementally once real polling resumes).
async function updateFantasyPointsForGameweek(masterDb, gameweek) {
  const result = { fantasy_players_updated: 0 };
  const { data: gwStats } = await masterDb
    .from('player_gameweek_stats').select('*').eq('gameweek', gameweek);
  if (!gwStats || gwStats.length === 0) return result;

  // Only count stats for teams whose match has actually started — same
  // filter as the Stock Market live view, for the same reason: the test
  // rig pre-stages a whole gameweek's stats, and without this, marking
  // one match finished would award points for all twenty teams at once.
  const { data: gwMatchStatus } = await masterDb
    .from('matches').select('home_team, away_team, status').eq('gameweek', gameweek);
  const startedTeams = new Set();
  (gwMatchStatus || []).forEach(m => {
    if (m.status === 'live' || m.status === 'finished') { startedTeams.add(m.home_team); startedTeams.add(m.away_team); }
  });
  const countableStats = gwStats.filter(s => startedTeams.has(s.team));
  if (countableStats.length === 0) return result;

  const { data: allPlayers } = await masterDb.from('players').select('id, element_type, total_points, event_points');
  const playerById = {};
  (allPlayers || []).forEach(p => { playerById[p.id] = p; });

  const updateRows = [];
  for (const stat of countableStats) {
    const player = playerById[stat.player_id];
    if (!player) continue;
    const newEventPoints = computeStandardFplPoints(player.element_type, stat);
    const previousEventPoints = player.event_points || 0;
    const newTotal = (player.total_points || 0) - previousEventPoints + newEventPoints;
    updateRows.push({ id: stat.player_id, event_points: newEventPoints, total_points: newTotal });
  }

  // One batch upsert instead of one .update() call per player (was 280
  // sequential round trips for a full gameweek — the single biggest
  // contributor to Advance Gameweek taking so long).
  if (updateRows.length > 0) {
    const { error: upsertErr } = await masterDb.from('players').upsert(updateRows, { onConflict: 'id' });
    if (upsertErr) {
      console.error('updateFantasyPointsForGameweek batch upsert failed:', upsertErr);
    } else {
      result.fantasy_players_updated = updateRows.length;
    }
  }
  return result;
}

// The missing piece that made "Your Rank" retroactive-transfer-exploitable:
// entry_points used to be recomputed live from whoever's CURRENTLY in a
// squad's players.total_points — meaning transferring in a player who
// scored well in a gameweek you didn't even own them for instantly
// inherited credit for those points. Real FPL never works this way — a
// season total should only reflect what your squad scored while those
// specific players were actually on it. This locks in each entry's score
// for the gameweek that just finished (using their squad exactly as it
// stood, captain included) into a genuinely accumulating total, called
// once per gameweek right after event_points is correct for it and
// before it gets reset for the next one.
// Shared finish trigger for season-long tournaments (Predictions,
// Fantasy) that use a simple highest-entry_points-wins structure — the
// same underlying idea Stock Market already has for its own end_gameweek
// check, generalized here rather than duplicated per type. Only fires
// once the end_gameweek's real matches have ALL genuinely finished, not
// merely reached, since Predictions/Fantasy both score progressively
// per-match rather than waiting for a whole-gameweek gate — calling this
// from a partial-gameweek context would finish the tournament too early.
async function checkAndFinishSeasonTournament(supabaseAdmin, masterDb, schemaName, gameweek) {
  const { data: gwMatches } = await masterDb.from('matches').select('status').eq('gameweek', gameweek);
  const allFinished = gwMatches && gwMatches.length > 0 && gwMatches.every(m => m.status === 'finished');
  if (!allFinished) return;

  const { data: liveTournaments } = await supabaseAdmin
    .schema(schemaName).from('tournaments')
    .select('id, entry_fee, end_gameweek, prize_places').eq('status', 'live');

  for (const t of (liveTournaments || [])) {
    if (!t.end_gameweek || gameweek < t.end_gameweek) continue;

    // Atomic claim, same pattern as LMS/Fantasy/Stock Market's
    // last_processed_gameweek — status flips 'live' -> 'finished' in the
    // same UPDATE that checks it's still 'live', so if two simultaneous
    // calls both reach this point only one actually claims the tournament;
    // the other's WHERE clause matches nothing and it safely skips ahead.
    // Previously this table was only marked finished at the very end,
    // after computing and writing winners — meaning two overlapping
    // requests could both compute winners and both write prize_awarded
    // for the same tournament. Harmless today only because prize_awarded
    // is always a flat SET, never incremented — claiming first removes
    // the risk entirely rather than relying on that happening to be true.
    const { data: claimed } = await supabaseAdmin
      .schema(schemaName).from('tournaments')
      .update({ status: 'finished' })
      .eq('id', t.id)
      .eq('status', 'live')
      .select('id')
      .maybeSingle();
    if (!claimed) continue; // already finished by another request

    const { data: entries } = await supabaseAdmin
      .schema(schemaName).from('tournament_entries')
      .select('id, entry_points')
      .eq('tournament_id', t.id)
      .order('entry_points', { ascending: false })
      .order('id', { ascending: true }); // deterministic tie-breaker, same reasoning as the relegation cutoff fix

    if (!entries || entries.length === 0) continue; // nothing to award — already marked finished above

    const topScore = entries[0].entry_points || 0;
    const prizePool = (t.entry_fee || 0) * entries.length;
    // 1st / 2nd / 3rd prizes: the tournament's own prize_places if set,
    // otherwise the standard rule. Players level on points share the
    // prizes for the places they cover.
    const places = prizePlacesFor(t, entries.length);
    const awards = splitPrizesByPlace(entries, places);

    for (const a of awards) {
      await supabaseAdmin.schema(schemaName).from('tournament_entries')
        .update({ prize_awarded: a.amount }).eq('id', a.id);
    }

    const paid = awards.reduce((s, a) => s + a.amount, 0);
    await logPlatformEvent(supabaseAdmin, {
      tournament_type: schemaName, tournament_id: t.id, gameweek, event_type: 'tournament_finished',
      message: `${schemaName === 'predictions' ? 'Predictions' : 'Fantasy'} finished GW${gameweek} — top score ${topScore}pts. Prizes: ${awards.map(a => `${a.place}${ordinalSuffix(a.place)} £${(a.amount / 100).toFixed(2)}`).join(', ') || 'none'} (pot £${(prizePool / 100).toFixed(2)}).`,
      details: { top_score: topScore, prize_pool: prizePool, prize_places: places, total_paid: paid, awards }
    });
  }
}

async function settleFantasyGameweekScores(masterDb, supabaseAdmin, gameweek) {
  const result = { fantasy_entries_settled: 0 };
  const { data: liveFantasyTournaments } = await supabaseAdmin
    .schema('fantasy').from('tournaments').select('id, last_settled_gameweek').eq('status', 'live');
  if (!liveFantasyTournaments || liveFantasyTournaments.length === 0) return result;

  const { data: allPlayers } = await masterDb.from('players').select('id, web_name, team, element_type, event_points');
  const playerById = {};
  (allPlayers || []).forEach(p => { playerById[p.id] = p; });
  const eventPointsById = {};
  (allPlayers || []).forEach(p => { eventPointsById[p.id] = p.event_points || 0; });

  // Real per-player stats for this specific gameweek (goals/assists/cards),
  // needed to show what actually happened for each squad member, not just
  // their point total.
  const { data: gwStatsRows } = await masterDb
    .from('player_gameweek_stats')
    .select('player_id, goals_scored, assists, yellow_cards, red_cards, minutes')
    .eq('gameweek', gameweek);
  const gwStatsById = {};
  (gwStatsRows || []).forEach(s => { gwStatsById[s.player_id] = s; });

  const updateRows = [];
  const historyRows = [];
  const entryCountByTournament = {};
  for (const t of liveFantasyTournaments) {
    // Atomic claim, same pattern as LMS's last_processed_gameweek — only
    // proceed if this tournament hasn't already been settled for this
    // gameweek or a later one. If two call sites race for the same
    // tournament+gameweek, only the first genuinely claims it; the
    // second's WHERE clause matches nothing and correctly no-ops.
    const { data: claimed, error: claimErr } = await supabaseAdmin
      .schema('fantasy').from('tournaments')
      .update({ last_settled_gameweek: gameweek })
      .eq('id', t.id)
      .or(`last_settled_gameweek.is.null,last_settled_gameweek.lt.${gameweek}`)
      .select('id')
      .maybeSingle();
    if (claimErr || !claimed) continue; // already settled, or a genuine error — skip either way

    const { data: entries } = await supabaseAdmin
      .schema('fantasy').from('tournament_entries')
      .select('*').eq('tournament_id', t.id);
    for (const e of (entries || [])) {
      const squad = e.squad_players || [];
      if (squad.length === 0) continue;
      let gwScore = 0;
      const posLabel = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };
      const squadSnapshot = squad.map(pid => {
        const pts = eventPointsById[pid] || 0;
        const isCaptain = pid === e.captain_id;
        const finalPts = isCaptain ? pts * 2 : pts;
        gwScore += finalPts;
        const p = playerById[pid] || {};
        const s = gwStatsById[pid] || {};
        return {
          player_id: pid,
          name: p.web_name || 'Unknown',
          team: p.team || null,
          position: posLabel[p.element_type] || null,
          is_captain: isCaptain,
          points: finalPts,
          base_points: pts,
          goals: s.goals_scored || 0,
          assists: s.assists || 0,
          yellow_cards: s.yellow_cards || 0,
          red_cards: s.red_cards || 0,
          minutes: s.minutes || 0
        };
      });
      updateRows.push({ ...e, entry_points: (e.entry_points || 0) + gwScore, last_gw_points: gwScore });
      historyRows.push({ tournament_id: t.id, entry_id: e.id, user_id: e.user_id, gameweek, points: gwScore, squad_snapshot: squadSnapshot });
      entryCountByTournament[t.id] = (entryCountByTournament[t.id] || 0) + 1;
    }
  }

  if (historyRows.length > 0) {
    const { error: histErr } = await supabaseAdmin
      .schema('fantasy').from('entry_gameweek_history')
      .upsert(historyRows, { onConflict: 'entry_id,gameweek' });
    if (histErr) console.error('Fantasy gameweek history upsert failed:', histErr);
  }

  if (updateRows.length > 0) {
    const { error } = await supabaseAdmin
      .schema('fantasy').from('tournament_entries').upsert(updateRows, { onConflict: 'id' });
    if (error) {
      console.error('settleFantasyGameweekScores upsert failed:', error);
      await logPlatformEvent(supabaseAdmin, {
        tournament_type: 'fantasy', gameweek, event_type: 'error', severity: 'error',
        message: `GW${gameweek} Fantasy settlement failed to write — scores were calculated but never saved.`,
        details: { error: error.message, entries_affected: updateRows.length }
      });
    } else {
      result.fantasy_entries_settled = updateRows.length;
      for (const [tournamentId, count] of Object.entries(entryCountByTournament)) {
        await logPlatformEvent(supabaseAdmin, {
          tournament_type: 'fantasy', tournament_id: tournamentId, gameweek, event_type: 'scoring_complete',
          message: `GW${gameweek} Fantasy scores locked in for ${count} entries.`,
          details: { entries_settled: count }
        });
      }
    }
  }
  return result;
}
// single-match "Simulate Match" tool — literally the same function, so a
// simulated match is generated identically regardless of which admin
// button triggered it. Mutates statByPlayerId in place (the caller owns
// the accumulator so bulk-gameweek calls can merge many matches' stats
// together before one upsert); returns the match update row.
function simulateOneMatchIntoAccumulator(m, gameweek, teamIdByName, playersByTeamId, statByPlayerId, markFinished = true) {
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const randInt = (max) => Math.floor(Math.random() * (max + 1));
  // Weighted toward realistic scorelines: 0,1,2 much more common than 3+
  const randomScore = () => {
    const r = Math.random();
    if (r < 0.28) return 0;
    if (r < 0.60) return 1;
    if (r < 0.85) return 2;
    if (r < 0.96) return 3;
    return 4;
  };

  const ensureStat = (p) => {
    if (!statByPlayerId[p.id]) {
      statByPlayerId[p.id] = {
        gameweek, player_id: p.id, team: null, web_name: p.web_name,
        photo: p.custom_photo_url || (p.photo ? `https://resources.premierleague.com/premierleague/photos/players/250x250/p${p.photo.replace('.jpg', '')}.png` : null),
        goals_scored: 0, assists: 0, yellow_cards: 0, red_cards: 0,
        clean_sheets: 0, goals_conceded: 0, saves: 0, minutes: 0,
        synced_at: new Date().toISOString()
      };
    }
    return statByPlayerId[p.id];
  };

  const homeScore = randomScore();
  const awayScore = randomScore();
  const matchUpdate = {
    id: m.id, gameweek, home_team: m.home_team, away_team: m.away_team,
    home_score: homeScore, away_score: awayScore, status: markFinished ? 'finished' : 'upcoming',
    result: homeScore > awayScore ? 'H' : awayScore > homeScore ? 'A' : 'D'
  };

  const homeTeamId = teamIdByName[m.home_team];
  const awayTeamId = teamIdByName[m.away_team];
  const homeSquad = playersByTeamId[homeTeamId] || [];
  const awaySquad = playersByTeamId[awayTeamId] || [];

  const simulateTeam = (squad, teamName, goalsFor, goalsAgainst) => {
    if (squad.length === 0) return;
    const mids = squad.filter(p => p.element_type === 3);
    const fwds = squad.filter(p => p.element_type === 4);

    // ~14 of the squad "play" this match — realistic starters+subs mix
    const shuffled = [...squad].sort(() => Math.random() - 0.5);
    const playing = shuffled.slice(0, Math.min(14, squad.length));
    playing.forEach(p => {
      const s = ensureStat(p);
      s.team = teamName;
      s.minutes = Math.random() < 0.75 ? 90 : (30 + randInt(59));
      s.goals_conceded = goalsAgainst;
      if (goalsAgainst === 0 && (p.element_type === 1 || p.element_type === 2)) s.clean_sheets = 1;
      if (Math.random() < 0.12) s.yellow_cards = 1;
      if (Math.random() < 0.01) s.red_cards = 1;
    });

    const playingGk = playing.find(p => p.element_type === 1);
    if (playingGk) {
      const s = ensureStat(playingGk);
      s.saves = goalsAgainst + randInt(4);
    }

    // Distribute this team's goals among players who actually played,
    // weighted toward attackers — same for assists.
    const attackers = playing.filter(p => fwds.includes(p) || mids.includes(p));
    const scorerPool = attackers.length > 0 ? attackers : playing;
    for (let i = 0; i < goalsFor; i++) {
      const scorer = pick(scorerPool);
      ensureStat(scorer).goals_scored += 1;
      if (Math.random() < 0.65) {
        const assistPool = playing.filter(p => p.id !== scorer.id && (mids.includes(p) || fwds.includes(p)));
        if (assistPool.length > 0) ensureStat(pick(assistPool)).assists += 1;
      }
    }
  };

  simulateTeam(homeSquad, m.home_team, homeScore, awayScore);
  simulateTeam(awaySquad, m.away_team, awayScore, homeScore);

  return matchUpdate;
}

async function generateTestGameweekData(masterDb, gameweek, localDb, markFinished = true) {
  try {
    const { data: matches, error: matchesErr } = await masterDb
      .from('matches').select('id, home_team, away_team, status').eq('gameweek', gameweek);
    if (matchesErr) return { status: 500, body: { error: matchesErr.message } };
    if (!matches || matches.length === 0) {
      return { status: 404, body: { error: `No real fixtures found for GW${gameweek} — run sync-fixtures first` } };
    }

    // Never regenerate a gameweek that's already finished — real results
    // exist that Predictions/Stock Market/LMS have already been scored or
    // settled against. Overwriting them here would silently swap those
    // results out from under everything already computed, without any of
    // it knowing the ground truth had changed. Confirmed as a real
    // corruption path, not a hypothetical: a finished gameweek's genuine
    // winners came back marked as losers after this ran a second time.
    if (matches.every(m => m.status === 'finished')) {
      return { status: 409, body: { error: `GW${gameweek} is already finished — refusing to regenerate and overwrite real results. Use clear_gameweek_stats_cache and reset match status first if you genuinely need to redo it.`, skipped: true } };
    }

    // This fabricates fake results — only ever safe in test mode. Checked
    // here, inside the function itself, so every caller (Advance
    // Gameweek, the direct admin action, Seed Season Data) is protected
    // uniformly, not just whichever one remembered to check first.
    const { data: pollingCheck } = await masterDb
      .from('master_clock').select('polling_paused').eq('id', 'current').maybeSingle();
    if (!pollingCheck || !pollingCheck.polling_paused) {
      return { status: 409, body: { error: `Refusing to generate fake results for GW${gameweek} — real polling is live. This can only ever run in test mode (polling paused).`, skipped: true } };
    }

    const { data: teams } = await masterDb.from('teams').select('id, name');
    const teamIdByName = {};
    (teams || []).forEach(t => { teamIdByName[t.name] = t.id; });

    const { data: allPlayers } = await masterDb
      .from('players').select('id, web_name, team, element_type, photo, custom_photo_url');

    const playersByTeamId = {};
    (allPlayers || []).forEach(p => {
      if (!playersByTeamId[p.team]) playersByTeamId[p.team] = [];
      playersByTeamId[p.team].push(p);
    });

    const statByPlayerId = {};
    const matchUpdates = matches.map(m =>
      simulateOneMatchIntoAccumulator(m, gameweek, teamIdByName, playersByTeamId, statByPlayerId, markFinished)
    );

    let matchesUpdatedOk = 0;
    const matchUpdateErrors = [];
    for (const mu of matchUpdates) {
      const { error: matchUpdateErr } = await masterDb.from('matches').update({
        home_score: mu.home_score, away_score: mu.away_score, status: mu.status, result: mu.result
      }).eq('id', mu.id);
      if (matchUpdateErr) {
        console.error(`generateTestGameweekData: failed to update match ${mu.id}:`, matchUpdateErr.message);
        matchUpdateErrors.push({ match_id: mu.id, error: matchUpdateErr.message });
      } else {
        matchesUpdatedOk++;
      }
    }

    const statRows = Object.values(statByPlayerId);
    const CHUNK = 200;
    for (let i = 0; i < statRows.length; i += CHUNK) {
      await masterDb.from('player_gameweek_stats').upsert(statRows.slice(i, i + CHUNK), { onConflict: 'gameweek,player_id' });
    }

    // Also scores Predictions for this gameweek, using the exact same
    // function live-scores.js will use for real in a few weeks — not a
    // reimplementation, the literal same code, just called directly here
    // since live-scores.js's own trigger (comparing against FPL's real
    // feed) will never fire for admin-generated fake results. Skipped
    // entirely when only seeding data (markFinished=false) — matches are
    // still 'upcoming', so there's nothing to score yet.
    let predictionsScored = false;
    if (markFinished) {
      try {
        const { calculatePointsForGameweek } = require('./live-scores.js');
        await calculatePointsForGameweek(localDb, masterDb, gameweek);
        predictionsScored = true;
      } catch (predErr) {
        console.error('generateTestGameweekData: Predictions scoring step failed (non-fatal):', predErr);
      }
    }

    return {
      status: 200,
      body: {
        success: true, gameweek,
        matches_updated: matchesUpdatedOk,
        matches_attempted: matchUpdates.length,
        match_update_errors: matchUpdateErrors.length > 0 ? matchUpdateErrors : undefined,
        players_with_stats: statRows.length, predictions_scored: predictionsScored
      }
    };
  } catch (err) {
    console.error('generateTestGameweekData error:', err);
    return { status: 500, body: { error: err.message } };
  }
}

// Transfers must lock the moment the CURRENT gameweek's first match
// kicks off — not stay open all the way through live play until the
// NEXT gameweek starts. Letting someone sell/buy mid-gameweek, after
// seeing how matches are actually going, would let them trade on
// information nobody else has yet. The window only reopens once the
// system has actually moved on to the next gameweek (via Advance
// Gameweek), whose own matches are still 'upcoming' at that point.
async function isStockMarketTransferWindowOpen(masterDb, supabaseAdmin, tournamentId, currentGW) {
  if (!currentGW) return { open: true, reason: null };

  const { data: bypassCheck } = await supabaseAdmin
    .schema('stockmarket').from('tournaments')
    .select('test_bypass_deadline').eq('id', tournamentId).maybeSingle();
  if (bypassCheck && bypassCheck.test_bypass_deadline) return { open: true, reason: null };

  const { data: gwMatches } = await masterDb.from('matches').select('status').eq('gameweek', currentGW);
  const anyStarted = (gwMatches || []).some(m => m.status === 'live' || m.status === 'finished');
  if (anyStarted) return { open: false, reason: 'Transfer window closed — this gameweek has started' };

  return { open: true, reason: null };
}

async function getNextGameweekDeadline(masterDb, currentGW) {
  const { data: nextMatches } = await masterDb
    .from('matches')
    .select('kickoff_time')
    .eq('gameweek', currentGW + 1);

  if (!nextMatches || nextMatches.length === 0) {
    return { deadlineMs: null, deadlineEpoch: null };
  }

  const earliestMs = nextMatches.reduce((min, m) => {
    const t = new Date(m.kickoff_time).getTime();
    return (min === null || t < min) ? t : min;
  }, null);

  return { deadlineMs: earliestMs, deadlineEpoch: earliestMs !== null ? Math.floor(earliestMs / 1000) : null };
}

async function syncGameweekStatsFromFPL(masterDb, gameweek, allowDebounce) {
  if (allowDebounce) {
    const { data: recent } = await masterDb
      .from('player_gameweek_stats')
      .select('synced_at')
      .eq('gameweek', gameweek)
      .not('synced_at', 'is', null)
      .order('synced_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (recent && recent.synced_at) {
      const ageMs = Date.now() - new Date(recent.synced_at).getTime();
      if (ageMs < 90000) {
        return { status: 200, body: { skipped: true, reason: 'synced recently', age_seconds: Math.round(ageMs / 1000) } };
      }
    }
  }

  try {
    const liveRes = await fetch(`https://fantasy.premierleague.com/api/event/${gameweek}/live/`);
    if (!liveRes.ok) {
      return { status: 502, body: { error: `FPL API returned ${liveRes.status} for GW${gameweek}` } };
    }
    const liveData = await liveRes.json();
    const elements = liveData.elements || [];

    if (elements.length === 0) {
      // Genuinely normal, not an error — this fires every 2 minutes for
      // the entire pre-season window, correctly reporting "nothing to
      // sync yet" since FPL has no live event data until the gameweek
      // actually kicks off. A 404 here looked exactly like a real
      // failure in the browser console and Vercel's logs, confirmed as
      // a real point of confusion. Every other sync function in this
      // file already uses a calm 200 {skipped: true} for its own
      // "nothing to do yet" case — this brings the same consistency here.
      return { status: 200, body: { skipped: true, reason: `No live data for GW${gameweek} yet — it may not have been played yet` } };
    }

    // Snapshot each player's team, name AND photo RIGHT NOW, at sync
    // time — not just team. This is what makes the row immune to FPL
    // ever reassigning this numeric ID to a different real player later.
    // Without this, every field here always reflects whoever holds this
    // ID *today*, even when displaying a gameweek from months ago — which
    // is exactly how a past gameweek's real stats can end up silently
    // displayed under a completely different, unrelated player's name.
    const { data: playerRows } = await masterDb.from('players').select('id, team, web_name, photo, custom_photo_url');
    const { data: teamRows } = await masterDb.from('teams').select('id, name');
    const teamNameById = {};
    (teamRows || []).forEach(t => { teamNameById[t.id] = t.name; });
    const identityByPlayerId = {};
    (playerRows || []).forEach(p => {
      identityByPlayerId[p.id] = {
        team: teamNameById[p.team] || null,
        web_name: p.web_name || null,
        photo: p.custom_photo_url || (p.photo ? `https://resources.premierleague.com/premierleague/photos/players/250x250/p${p.photo.replace('.jpg', '')}.png` : null)
      };
    });

    const syncedAt = new Date().toISOString();
    const statRows = elements.map(el => {
      const identity = identityByPlayerId[el.id] || {};
      return {
        gameweek, player_id: el.id,
        team: identity.team || null,
        web_name: identity.web_name || null,
        photo: identity.photo || null,
        goals_scored: el.stats?.goals_scored || 0,
        assists: el.stats?.assists || 0,
        yellow_cards: el.stats?.yellow_cards || 0,
        red_cards: el.stats?.red_cards || 0,
        clean_sheets: el.stats?.clean_sheets || 0,
        goals_conceded: el.stats?.goals_conceded || 0,
        saves: el.stats?.saves || 0,
        minutes: el.stats?.minutes || 0,
        synced_at: syncedAt
      };
    });

    const CHUNK = 200;
    for (let i = 0; i < statRows.length; i += CHUNK) {
      await masterDb.from('player_gameweek_stats').upsert(statRows.slice(i, i + CHUNK), { onConflict: 'gameweek,player_id' });
    }

    return { status: 200, body: { success: true, gameweek, players_synced: statRows.length } };
  } catch (err) {
    console.error('syncGameweekStatsFromFPL error:', err);
    return { status: 500, body: { error: err.message } };
  }
}

async function fetchRarityPool(masterDb, rarity, positionKey) {
  const elementType = POSITION_ELEMENT_TYPE[positionKey];
  const isBronze = rarity.toUpperCase() === 'BRONZE';

  // No photo_verified filter here — confirmed redundant. The frontend
  // (stockmarket-draft.html) already falls back to a real team shirt
  // image whenever a player has no photo, or when a photo URL exists
  // but fails to load. Filtering on photo_verified here only ever
  // shrank the real pool (confirmed: GK Bronze went from 12 candidates
  // down to 5) for a problem that's already solved on the display side.
  const baseSelect = () => masterDb
    .from('players')
    .select('id, web_name, element_type, team, total_points, now_cost, photo, photo_verified, custom_photo_url')
    .eq('element_type', elementType)
    .neq('status', 'u')
    .neq('status', 'i')  // injured players shouldn't be offered in any pack — starter draft or transfer/buying
    .order('total_points', { ascending: false })
    .limit(200);

  if (!isBronze) {
    const { data, error } = await baseSelect().eq('rank_tier', rarity.toUpperCase());
    if (error) { console.error('fetchRarityPool error:', error); return []; }
    return data || [];
  }

  // Bronze also catches genuinely new signings (rank_tier never computed
  // for them yet) — without this, a real player who transfers in after
  // the ranking was last run would have rank_tier=NULL and be invisible
  // to every single pack, permanently, until someone remembers to
  // manually re-run the ranking. Silver/Gold stay strict — being new
  // and unproven is a Bronze-level bet, not a Silver/Gold one. Two
  // separate simple queries, merged here, rather than one query stacking
  // two .or() calls — no precedent anywhere else in this codebase for
  // that pattern, so not worth risking on something this important.
  const [confirmedBronze, newSignings] = await Promise.all([
    baseSelect().eq('rank_tier', 'BRONZE'),
    baseSelect().is('rank_tier', null)
  ]);
  if (confirmedBronze.error) { console.error('fetchRarityPool error (confirmed):', confirmedBronze.error); }
  if (newSignings.error) { console.error('fetchRarityPool error (new signings):', newSignings.error); }
  return [...(confirmedBronze.data || []), ...(newSignings.data || [])];
}

function candidateCard(p, teamNameById, rarity, position) {
  return {
    id: p.id,
    name: p.web_name,
    team: teamNameById[p.team] || '',
    total_points: p.total_points,
    cost: p.now_cost ? (p.now_cost / 10).toFixed(1) : null,
    photo: p.custom_photo_url || (p.photo ? `${FPL_PHOTO_URL}${p.photo.replace('.jpg', '')}.png` : null),
    rarity,
    position
  };
}

async function buildCandidatePool(supabaseAdmin, masterDb, tournamentId, config, opts) {
  const maxCopies = await getMaxCopiesAllowed(supabaseAdmin, tournamentId, config);

  const { data: marketRows } = await supabaseAdmin
    .schema('stockmarket').from('player_market')
    .select('player_id, ownership_count')
    .eq('tournament_id', tournamentId);
  const cappedIds = new Set((marketRows || []).filter(m => m.ownership_count >= maxCopies).map(m => m.player_id));

  const { data: teamRows } = await masterDb.from('teams').select('id, name');
  const teamNameById = {};
  (teamRows || []).forEach(t => { teamNameById[t.id] = t.name; });

  if (opts.mode === 'starter') {
    const picked = [];
    for (const rarity of ['Bronze', 'Silver', 'Gold']) {
      const matrix = STARTER_PACK_MATRIX[rarity];
      for (const pos of ['gk', 'def', 'mid', 'fwd']) {
        const needed = matrix[pos] || 0;
        if (needed === 0) continue;
        const pool = await fetchRarityPool(masterDb, rarity, pos);
        const eligible = pool.filter(p => !cappedIds.has(p.id));
        const chosen = shuffleArray(eligible).slice(0, needed);
        chosen.forEach(p => picked.push(candidateCard(p, teamNameById, rarity, pos)));
      }
    }
    return picked;
  }

  // Transfer pack: targeted position, single rarity tier, offer 6 candidates
  const pool = await fetchRarityPool(masterDb, opts.packType, opts.position);
  const eligible = pool.filter(p => !cappedIds.has(p.id));
  const chosen = shuffleArray(eligible).slice(0, 6);
  return chosen.map(p => candidateCard(p, teamNameById, opts.packType, opts.position));
}

async function processStockMarketGameweek(supabaseAdmin, masterDb, tournamentId, gameweek) {
  try {
    // Atomic claim — same race-condition fix as LMS.
    const { data: claimed, error: claimError } = await supabaseAdmin
      .schema('stockmarket').from('tournaments')
      .update({ last_processed_gameweek: gameweek })
      .eq('id', tournamentId)
      .neq('status', 'finished')
      .or(`last_processed_gameweek.is.null,last_processed_gameweek.lt.${gameweek}`)
      .select('id, end_gameweek, entry_fee, gameweek')
      .maybeSingle();

    if (claimError) { console.error('processStockMarketGameweek claim error:', claimError); return { ok: false, step: 'claim', error: claimError.message }; }
    if (!claimed) return { ok: false, step: 'claim', reason: 'Claim returned no row — already processed this gameweek, tournament finished, or update matched nothing.' };

    const { data: marketRows, error: marketError } = await supabaseAdmin
      .schema('stockmarket').from('player_market')
      .select('*')
      .eq('tournament_id', tournamentId);

    if (marketError) return { ok: false, step: 'marketRows', error: marketError.message };
    if (!marketRows || marketRows.length === 0) return { ok: false, step: 'marketRows', reason: 'No player_market rows found for this tournament.' };

    const { data: config } = await supabaseAdmin
      .schema('stockmarket').from('config')
      .select('*')
      .eq('tournament_id', tournamentId)
      .maybeSingle();

    if (!config) return { ok: false, step: 'config', reason: 'No stockmarket.config row exists for this tournament_id.' };

    const eventWeights = config.event_weights || {};
    const matchSharePct = config.match_share_pct != null ? Number(config.match_share_pct) : 0.8;
    const goalCap = config.goal_cap || 3;
    const assistCap = config.assist_cap || 3;
    const slotValue = config.slot_value || 0;
    const totalPot = marketRows.reduce((s, p) => s + (p.current_value || 0), 0);

    // Build prices map keyed by player_id (string, for object key safety)
    const prices = {};
    marketRows.forEach(p => { prices[String(p.player_id)] = { ...p }; });

    // Snapshot pre-redistribution shares, so benched players (frozen this
    // week) can have their bonus_value adjusted to exactly cancel out
    // whatever the shared stock moves by — private to them, doesn't touch
    // what other owners of the same player see.
    const oldShareByPid = {};
    marketRows.forEach(p => {
      oldShareByPid[String(p.player_id)] = p.ownership_count > 0 ? Math.round((p.current_value || 0) / p.ownership_count) : 0;
    });

    // Map each player's team to the real match they're playing this gameweek
    const { data: gwMatches } = await masterDb
      .from('matches')
      .select('home_team, away_team, status')
      .eq('gameweek', gameweek);

    const teamToMatchKey = {};
    (gwMatches || []).forEach((m, idx) => {
      const key = `match_${idx}`;
      teamToMatchKey[m.home_team] = key;
      teamToMatchKey[m.away_team] = key;
    });

    // Group selected players by which match they're in
    const matchGroups = {}; // matchKey -> [player_id strings]
    Object.keys(prices).forEach(pid => {
      const team = prices[pid].team;
      const matchKey = teamToMatchKey[team];
      if (!matchKey) return;
      (matchGroups[matchKey] = matchGroups[matchKey] || []).push(pid);
    });

    // The master database is the single source of truth for every
    // gameweek's stats. First read of any gameweek pulls from FPL's live
    // feed (real data, works for any gameweek that's actually been
    // played — including past ones, useful for testing by rewinding the
    // master clock) and caches it locally. Every read after that comes
    // from the local table only — real season data and admin-synced
    // historical data live in exactly the same place.
    let liveElements = [];
    try {
      const { data: cachedStats } = await masterDb
        .from('player_gameweek_stats')
        .select('*')
        .eq('gameweek', gameweek);

      if (cachedStats && cachedStats.length > 0) {
        liveElements = cachedStats.map(s => ({
          id: s.player_id,
          stats: {
            goals_scored: s.goals_scored, assists: s.assists,
            yellow_cards: s.yellow_cards, red_cards: s.red_cards,
            clean_sheets: s.clean_sheets, goals_conceded: s.goals_conceded,
            saves: s.saves, minutes: s.minutes
          }
        }));
        console.log(`Stock Market GW${gameweek}: read ${liveElements.length} stat rows from the local master cache`);
      } else {
        const liveRes = await fetch(`https://fantasy.premierleague.com/api/event/${gameweek}/live/`);
        if (liveRes.ok) {
          const liveData = await liveRes.json();
          liveElements = liveData.elements || [];

          if (liveElements.length > 0) {
            const cacheRows = liveElements.map(el => ({
              gameweek, player_id: el.id,
              goals_scored: el.stats?.goals_scored || 0,
              assists: el.stats?.assists || 0,
              yellow_cards: el.stats?.yellow_cards || 0,
              red_cards: el.stats?.red_cards || 0,
              clean_sheets: el.stats?.clean_sheets || 0,
              goals_conceded: el.stats?.goals_conceded || 0,
              saves: el.stats?.saves || 0,
              minutes: el.stats?.minutes || 0
            }));
            const CHUNK = 200;
            for (let i = 0; i < cacheRows.length; i += CHUNK) {
              await masterDb.from('player_gameweek_stats').upsert(cacheRows.slice(i, i + CHUNK), { onConflict: 'gameweek,player_id' });
            }
            console.log(`Stock Market GW${gameweek}: cached ${cacheRows.length} real FPL stat rows into the local master table`);
          }
        }
      }
    } catch (fetchErr) {
      console.error('Failed to fetch gameweek stats:', fetchErr);
      return { ok: false, step: 'statsFetch', error: fetchErr.message };
    }

    const redCardPids = [];

    liveElements.forEach(el => {
      const pid = String(el.id);
      const priceData = prices[pid];
      if (!priceData) return; // not selected by anyone — not part of this market

      const weights = eventWeights[priceData.position];
      if (!weights) return;

      const stats = el.stats || {};
      let rawScore = 0;

      const cappedGoals = Math.min(stats.goals_scored || 0, goalCap);
      const cappedAssists = Math.min(stats.assists || 0, assistCap);
      if (cappedGoals > 0 && weights.goal) rawScore += cappedGoals * weights.goal;
      if (cappedAssists > 0 && weights.assist) rawScore += cappedAssists * weights.assist;
      if ((stats.yellow_cards || 0) > 0 && weights.yellow_card) rawScore += stats.yellow_cards * weights.yellow_card;
      if ((stats.clean_sheets || 0) > 0 && weights.clean_sheet) rawScore += weights.clean_sheet;
      if ((stats.goals_conceded || 0) > 0 && weights.goal_conceded) rawScore += stats.goals_conceded * weights.goal_conceded;
      if ((stats.saves || 0) > 0 && weights.save) rawScore += stats.saves * weights.save;

      if (rawScore !== 0) {
        const delta = Math.round(rawScore * slotValue * (priceData.ownership_count || 1));
        const team = priceData.team;
        const matchKey = teamToMatchKey[team];
        const sameMatchPids = matchKey ? (matchGroups[matchKey] || []) : [];
        redistributeTwoTier(prices, pid, delta, totalPot, matchSharePct, sameMatchPids);
      }

      prices[pid].last_gw_stats = {
        goals: stats.goals_scored || 0,
        assists: stats.assists || 0,
        yellow_cards: stats.yellow_cards || 0,
        red_cards: stats.red_cards || 0,
        clean_sheets: stats.clean_sheets || 0,
        goals_conceded: stats.goals_conceded || 0,
        saves: stats.saves || 0,
        minutes: stats.minutes || 0
      };

      if ((stats.red_cards || 0) > 0) redCardPids.push(pid);
    });

    // Catastrophic red card — full current value wiped, redistributed away
    redCardPids.forEach(pid => {
      const p = prices[pid];
      if (!p || (p.current_value || 0) <= 0) return;
      const delta = -p.current_value;
      const team = p.team;
      const matchKey = teamToMatchKey[team];
      const sameMatchPids = matchKey ? (matchGroups[matchKey] || []) : [];
      redistributeTwoTier(prices, pid, delta, totalPot, matchSharePct, sameMatchPids);
      if (prices[pid].last_gw_stats) prices[pid].last_gw_stats.catastrophic_red_card = true;
    });

    // Save updated market rows
    for (const pid of Object.keys(prices)) {
      const p = prices[pid];
      await supabaseAdmin.schema('stockmarket').from('player_market')
        .update({
          last_week_value: marketRows.find(m => String(m.player_id) === pid)?.current_value || 0,
          current_value: p.current_value,
          last_gw_stats: p.last_gw_stats || null
        })
        .eq('tournament_id', tournamentId)
        .eq('player_id', Number(pid));
    }

    // Benching freeze (kept): a benched player's contribution to the
    // owner's value is cancelled out privately each week — the shared
    // stock still moves normally for anyone else holding them actively.
    const { data: entriesForClock } = await supabaseAdmin
      .schema('stockmarket').from('tournament_entries')
      .select('*')
      .eq('tournament_id', tournamentId)
      .eq('squad_locked', true);

    const { data: clockConfig } = await supabaseAdmin
      .schema('stockmarket').from('config')
      .select('*').eq('tournament_id', tournamentId).maybeSingle();
    const clockSlotValue = (clockConfig && clockConfig.slot_value) || 0;

    for (const entry of (entriesForClock || [])) {
      const squad = entry.squad_players || [];
      let changed = false;

      for (const slot of squad) {
        if (!slot || slot.empty || !slot.is_sub) continue;
        const p = prices[String(slot.player_id)];
        if (!p) continue;
        const newShare = p.ownership_count > 0 ? Math.round((p.current_value || 0) / p.ownership_count) : 0;
        const oldShare = oldShareByPid[String(slot.player_id)] || 0;
        const delta = newShare - oldShare;
        if (delta !== 0) {
          slot.bonus_value = (slot.bonus_value || 0) - delta;
          changed = true;
        }
      }

      // Mandatory 1 sell per gameweek: if this entry didn't make a manual
      // sell this gameweek AND doesn't already have an empty slot waiting
      // to be filled, the system picks a random active (non-benched)
      // player, sells them, and immediately buys a random Bronze-tier
      // replacement in the same position — so nobody ever starts a
      // gameweek's matches with a gap in their squad. Doesn't apply on
      // the tournament's very first processed gameweek — the market's
      // only just gone live, nobody's had a real chance to transfer yet.
      const isFirstProcessedWeek = gameweek === claimed.gameweek;
      const alreadySoldThisGw = entry.last_transfer_gameweek === gameweek;
      const hasEmptySlot = squad.some(s => s.empty);

      if (!isFirstProcessedWeek && !alreadySoldThisGw && !hasEmptySlot) {
        const activeIdxs = squad
          .map((s, i) => ({ s, i }))
          .filter(({ s }) => s && !s.empty && !s.is_sub)
          .map(({ i }) => i);

        if (activeIdxs.length > 0) {
          const sellIdx = activeIdxs[Math.floor(Math.random() * activeIdxs.length)];
          const soldSlot = squad[sellIdx];
          const p = prices[String(soldSlot.player_id)];

          if (p) {
            const ownership = p.ownership_count || 1;
            const sharedShare = Math.round((p.current_value || 0) / ownership);
            const yourValue = sharedShare + (soldSlot.bonus_value || 0);
            const reseed = Math.min(yourValue, clockSlotValue);

            const newOwnership = Math.max(0, ownership - 1);
            const newMarketValue = newOwnership > 0
              ? Math.round((p.current_value || 0) * (newOwnership / ownership))
              : 0;
            await supabaseAdmin.schema('stockmarket').from('player_market')
              .update({ ownership_count: newOwnership, current_value: newMarketValue })
              .eq('tournament_id', tournamentId).eq('player_id', soldSlot.player_id);
            p.ownership_count = newOwnership;
            p.current_value = newMarketValue;

            const remainder = yourValue - reseed;
            const others = squad.filter((s, j) => j !== sellIdx && !s.empty && !s.is_sub);
            if (others.length > 0 && remainder > 0) {
              const share = Math.floor(remainder / others.length);
              others.forEach(o => { o.bonus_value = (o.bonus_value || 0) + share; });
            }

            const positionKey = POSITION_KEY[soldSlot.position] || soldSlot.position;
            const soldInfo = { player_id: soldSlot.player_id, name: soldSlot.name, team: soldSlot.team, position: positionKey, value: yourValue };

            // Immediately auto-buy a random Bronze-tier replacement in the
            // same position, funded from the reserve + shortfall, exactly
            // like a manual buy.
            const bronzePool = await buildCandidatePool(supabaseAdmin, masterDb, tournamentId, clockConfig || {}, { mode: 'transfer', packType: 'Bronze', position: positionKey });
            const ownedIds = new Set(squad.filter(s => !s.empty).map(s => s.player_id));
            const eligible = bronzePool.filter(c => !ownedIds.has(c.id));

            if (eligible.length > 0) {
              const chosen = eligible[Math.floor(Math.random() * eligible.length)];
              const bronzeFee = packPriceFor(clockConfig, 'Bronze');
              const shortfall = Math.max(0, bronzeFee - reseed);
              const finalOthers = squad.filter((s, j) => j !== sellIdx && !s.empty && !s.is_sub);
              if (shortfall > 0 && finalOthers.length > 0) {
                const share = Math.ceil(shortfall / finalOthers.length);
                finalOthers.forEach(o => { o.bonus_value = Math.max(0, (o.bonus_value || 0) - share); });
              }

              squad[sellIdx] = {
                player_id: chosen.id, position: positionKey, name: chosen.name, team: chosen.team,
                bonus_value: Math.max(0, reseed - bronzeFee),
                acquired_gameweek: gameweek, is_sub: false
              };

              const { data: existingMarket } = await supabaseAdmin
                .schema('stockmarket').from('player_market')
                .select('*').eq('tournament_id', tournamentId).eq('player_id', chosen.id).maybeSingle();
              if (existingMarket) {
                await supabaseAdmin.schema('stockmarket').from('player_market')
                  .update({ ownership_count: (existingMarket.ownership_count || 0) + 1 })
                  .eq('id', existingMarket.id);
              } else {
                await supabaseAdmin.schema('stockmarket').from('player_market').insert({
                  tournament_id: tournamentId, player_id: chosen.id, name: chosen.name,
                  position: { gk: 'Goalkeeper', def: 'Defender', mid: 'Midfielder', fwd: 'Forward' }[positionKey] || '',
                  team: chosen.team, ownership_count: 1, current_value: 0, last_week_value: 0
                });
              }

              // Spread the auto-buy fee across every OTHER entrant, same as a manual buy.
              const { data: otherEntries } = await supabaseAdmin
                .schema('stockmarket').from('tournament_entries')
                .select('id, squad_players').eq('tournament_id', tournamentId).neq('id', entry.id).eq('squad_locked', true);
              if (otherEntries && otherEntries.length > 0 && bronzeFee > 0) {
                const allOtherPlayers = [];
                otherEntries.forEach(other => {
                  (other.squad_players || []).filter(s => !s.empty).forEach(s => allOtherPlayers.push({ entry: other, slot: s }));
                });
                if (allOtherPlayers.length > 0) {
                  const baseShare = Math.floor(bronzeFee / allOtherPlayers.length);
                  const remainder = bronzeFee - (baseShare * allOtherPlayers.length);
                  allOtherPlayers.forEach((item, i) => {
                    const bump = baseShare + (i < remainder ? 1 : 0);
                    item.slot.bonus_value = (item.slot.bonus_value || 0) + bump;
                  });
                  for (const other of otherEntries) {
                    await supabaseAdmin.schema('stockmarket').from('tournament_entries')
                      .update({ squad_players: other.squad_players }).eq('id', other.id);
                  }
                }
              }

              entry.pending_auto_notice = {
                gameweek, sold: soldInfo,
                bought: { player_id: chosen.id, name: chosen.name, team: chosen.team, position: positionKey, photo: chosen.photo, rarity: 'Bronze', fee: bronzeFee }
              };
            } else {
              // No eligible Bronze replacement — leave the slot empty rather
              // than fail silently; the usual empty-slot notification covers it.
              squad[sellIdx] = { empty: true, position: positionKey, reserved_value: reseed };
              entry.pending_auto_notice = { gameweek, sold: soldInfo, bought: null };
            }

            changed = true;
          }
        }
      }

      if (changed) {
        await supabaseAdmin.schema('stockmarket').from('tournament_entries')
          .update({ squad_players: squad, pending_auto_notice: entry.pending_auto_notice || null }).eq('id', entry.id);
      }
    }

    // Recalculate every entrant's portfolio from the final prices
    const { data: entries } = await supabaseAdmin
      .schema('stockmarket').from('tournament_entries')
      .select('id, current_value, squad_players')
      .eq('tournament_id', tournamentId);

    let actualTotal = 0;

    for (const entry of (entries || [])) {
      const squad = entry.squad_players || [];
      const newValue = Math.round(squad.reduce((sum, sp) => {
        if (sp.empty) return sum + (sp.reserved_value || 0);
        const p = prices[String(sp.player_id)];
        const sharePart = p ? (p.current_value || 0) / (p.ownership_count || 1) : 0;
        return sum + sharePart + (sp.bonus_value || 0);
      }, 0));

      actualTotal += newValue;

      await supabaseAdmin.schema('stockmarket').from('tournament_entries')
        .update({ last_week_value: entry.current_value, current_value: newValue })
        .eq('id', entry.id);
    }

    // Zero-sum audit: log every gameweek's actual total against what the
    // pot should be. This is the whole system's core promise — the total
    // must never grow or shrink, only move between players. Any drift
    // here means value is leaking somewhere in the redistribution math.
    try {
      const expectedPot = (claimed.entry_fee || 0) * (entries || []).length;
      await supabaseAdmin.schema('stockmarket').from('audit_log').insert({
        tournament_id: tournamentId, gameweek, expected_pot: expectedPot,
        actual_total: actualTotal, drift: actualTotal - expectedPot
      });
    } catch (auditErr) {
      console.error('audit_log insert failed:', auditErr);
    }

    // Season over once we've processed the tournament's final gameweek —
    // final portfolio values ARE the payout, nothing further to calculate
    // since the whole system stays zero-sum throughout.
    if (claimed.end_gameweek && gameweek >= claimed.end_gameweek) {
      await supabaseAdmin.schema('stockmarket').from('tournaments')
        .update({ status: 'finished' })
        .eq('id', tournamentId);

      const { data: allFinalEntries2 } = await supabaseAdmin
        .schema('stockmarket').from('tournament_entries')
        .select('id, current_value').eq('tournament_id', tournamentId);
      for (const e of (allFinalEntries2 || [])) {
        await supabaseAdmin.schema('stockmarket').from('tournament_entries')
          .update({ final_value: e.current_value }).eq('id', e.id);
      }
    }

    const selectedWithLiveData = liveElements.filter(el => prices[String(el.id)]).length;
    console.log(`Stock Market ${tournamentId} GW${gameweek} processed — ${selectedWithLiveData} selected players had live data, ${redCardPids.length} catastrophic red cards`);
    return { ok: true, step: 'complete', selectedWithLiveData, redCards: redCardPids.length, totalLiveElements: liveElements.length };
  } catch (error) {
    console.error('processStockMarketGameweek error:', error);
    return { ok: false, step: 'exception', error: error.message };
  }
}

module.exports.recalculateLmsForGameweekCorrection = recalculateLmsForGameweekCorrection;

// Exported so live-scores.js (the real polling endpoint) can drive the
// SAME full settlement chain the admin's "Mark Games Finished" tool
// already proves correct — Fantasy and LMS previously only ever updated
// via a manual admin click, with no automatic trigger at all once real
// users are live. Not a reimplementation: these are the exact same
// functions, same order, already exercised across a full 8-gameweek test.
module.exports.checkAndFinishSeasonTournament = checkAndFinishSeasonTournament;
module.exports.updateFantasyPointsForGameweek = updateFantasyPointsForGameweek;
module.exports.updateLmsPicksForGameweek = updateLmsPicksForGameweek;
module.exports.finalizeGameweekIfComplete = finalizeGameweekIfComplete;
module.exports.forceSellDepartedPlayers = forceSellDepartedPlayers;
