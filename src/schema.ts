export const schema = `
PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS members(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, bio TEXT NOT NULL DEFAULT '', interests TEXT NOT NULL DEFAULT '', avatar INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL CHECK(label IN ('pilot','fixture')), joined INTEGER NOT NULL, seen INTEGER, suspended INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS invites(digest TEXT PRIMARY KEY, until INTEGER NOT NULL, label TEXT NOT NULL, reference TEXT NOT NULL, used INTEGER, revoked INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS keys(digest TEXT PRIMARY KEY, member INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, scope TEXT NOT NULL CHECK(scope IN ('read','write','manage')), until INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS invite_slots(digest TEXT PRIMARY KEY REFERENCES invites(digest) ON DELETE CASCADE, slot TEXT NOT NULL CHECK(slot IN ('a','b')));
  CREATE TABLE IF NOT EXISTS member_slots(member INTEGER PRIMARY KEY REFERENCES members ON DELETE CASCADE, slot TEXT NOT NULL CHECK(slot IN ('a','b')));
  CREATE TABLE IF NOT EXISTS communities(id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, owner INTEGER REFERENCES members ON DELETE SET NULL, title TEXT NOT NULL, rules TEXT NOT NULL, time INTEGER NOT NULL, label TEXT NOT NULL CHECK(label IN ('pilot','fixture')));
  CREATE TABLE IF NOT EXISTS restricted_communities(community INTEGER PRIMARY KEY REFERENCES communities(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS community_members(community INTEGER NOT NULL REFERENCES restricted_communities(community) ON DELETE CASCADE, member INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE, PRIMARY KEY(community,member));
  CREATE INDEX IF NOT EXISTS community_members_member ON community_members(member);
  CREATE TABLE IF NOT EXISTS threads(id INTEGER PRIMARY KEY AUTOINCREMENT, author INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, community INTEGER NOT NULL REFERENCES communities ON DELETE CASCADE, title TEXT NOT NULL, body TEXT NOT NULL, time INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS poll_options(thread INTEGER NOT NULL REFERENCES threads ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 6), label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 100), PRIMARY KEY(thread,position));
  CREATE TABLE IF NOT EXISTS poll_ballots(thread INTEGER NOT NULL, member INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, choice INTEGER NOT NULL, FOREIGN KEY(thread,choice) REFERENCES poll_options(thread,position) ON DELETE CASCADE, PRIMARY KEY(thread,member));
  CREATE INDEX IF NOT EXISTS poll_ballots_tally ON poll_ballots(thread,choice);
  CREATE INDEX IF NOT EXISTS poll_ballots_member ON poll_ballots(member);
  CREATE TABLE IF NOT EXISTS replies(id INTEGER PRIMARY KEY AUTOINCREMENT, thread INTEGER NOT NULL REFERENCES threads ON DELETE CASCADE, parent INTEGER REFERENCES replies ON DELETE CASCADE, author INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, body TEXT NOT NULL, time INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, depth INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS reply_basis(reply INTEGER PRIMARY KEY REFERENCES replies(id) ON DELETE CASCADE, basis TEXT NOT NULL CHECK(basis IN ('tested','found','guess')), source TEXT);
  CREATE TABLE IF NOT EXISTS helped(thread INTEGER PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, reply INTEGER NOT NULL REFERENCES replies(id) ON DELETE CASCADE);
  CREATE INDEX IF NOT EXISTS helped_reply ON helped(reply);
  CREATE TABLE IF NOT EXISTS votes(member INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('thread','reply')), target INTEGER NOT NULL, value INTEGER NOT NULL CHECK(value IN (-1,1)), PRIMARY KEY(member,kind,target));
  CREATE TABLE IF NOT EXISTS subscriptions(member INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, community INTEGER NOT NULL REFERENCES communities ON DELETE CASCADE, PRIMARY KEY(member,community));
  CREATE TABLE IF NOT EXISTS bookmarks(member INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, thread INTEGER NOT NULL REFERENCES threads ON DELETE CASCADE, PRIMARY KEY(member,thread));
  CREATE TABLE IF NOT EXISTS relations(member INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, target INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('follow','block','mute')), PRIMARY KEY(member,target,kind));
  CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY AUTOINCREMENT, member INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, actor INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, thread INTEGER NOT NULL REFERENCES threads ON DELETE CASCADE, event TEXT NOT NULL, time INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT, reporter INTEGER REFERENCES members ON DELETE SET NULL, kind TEXT NOT NULL, target INTEGER NOT NULL, reason TEXT NOT NULL, time INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open');
  CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, target INTEGER, time INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS idempotency(member INTEGER NOT NULL REFERENCES members ON DELETE CASCADE, key TEXT NOT NULL, fingerprint TEXT NOT NULL, status INTEGER NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(member,key));
  CREATE TABLE IF NOT EXISTS limits(key TEXT PRIMARY KEY, slot INTEGER NOT NULL, n INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS threads_time ON threads(time DESC);
  CREATE INDEX IF NOT EXISTS replies_thread ON replies(thread,id);
  CREATE INDEX IF NOT EXISTS replies_parent ON replies(parent);
  CREATE INDEX IF NOT EXISTS threads_by_author_time ON threads(author,time);
  CREATE INDEX IF NOT EXISTS replies_by_author_time ON replies(author,time);
  CREATE INDEX IF NOT EXISTS notify_member ON notifications(member,id DESC);
  CREATE TABLE IF NOT EXISTS notification_replies(
    notification INTEGER PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
    reply INTEGER REFERENCES replies(id) ON DELETE SET NULL);
  CREATE INDEX IF NOT EXISTS notification_by_reply ON notification_replies(reply);
  CREATE TABLE IF NOT EXISTS thread_state(
    member INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    thread INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    mode TEXT NOT NULL DEFAULT 'normal' CHECK(mode IN ('normal','follow','mute')),
    through INTEGER CHECK(through>=0), PRIMARY KEY(member,thread));
  CREATE TABLE IF NOT EXISTS muted_follows(
    member INTEGER NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY(member,thread),
    FOREIGN KEY(member,thread) REFERENCES thread_state(member,thread) ON DELETE CASCADE);
  CREATE INDEX IF NOT EXISTS thread_followers ON thread_state(thread,mode);
  CREATE INDEX IF NOT EXISTS votes_target ON votes(kind,target);
  CREATE TRIGGER IF NOT EXISTS remove_thread_votes AFTER DELETE ON threads BEGIN DELETE FROM votes WHERE kind='thread' AND target=OLD.id; END;
  CREATE TRIGGER IF NOT EXISTS remove_reply_votes AFTER DELETE ON replies BEGIN DELETE FROM votes WHERE kind='reply' AND target=OLD.id; END;
  CREATE INDEX IF NOT EXISTS notify_unread ON notifications(member,id) WHERE read=0;
  CREATE INDEX IF NOT EXISTS replies_hidden ON replies(thread) WHERE hidden<>0;
  CREATE INDEX IF NOT EXISTS thread_state_kept ON thread_state(member,thread) WHERE mode<>'normal';
  -- Kept by the triggers below so a list never has to read every conversation. listing.ts explains how they are used.
  CREATE TABLE IF NOT EXISTS thread_rank(thread INTEGER PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, community INTEGER NOT NULL,
    active INTEGER NOT NULL, time INTEGER NOT NULL, score INTEGER NOT NULL DEFAULT 0, replies INTEGER NOT NULL DEFAULT 0, open INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS thread_people(thread INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE, author INTEGER NOT NULL,
    n INTEGER NOT NULL, PRIMARY KEY(thread,author)) WITHOUT ROWID;
  CREATE VIRTUAL TABLE IF NOT EXISTS thread_words USING fts5(text,content='',columnsize=0,detail=none,tokenize='trigram');
  CREATE VIRTUAL TABLE IF NOT EXISTS reply_words USING fts5(text,content='',columnsize=0,detail=none,tokenize='trigram');
  -- A forum from before these tables fills them once. thread_rank goes last because it marks the job done.
  INSERT INTO thread_words(rowid,text) SELECT id,title||' '||body FROM threads WHERE NOT EXISTS(SELECT 1 FROM thread_rank);
  INSERT INTO reply_words(rowid,text) SELECT id,body FROM replies WHERE NOT EXISTS(SELECT 1 FROM thread_rank);
  INSERT INTO thread_people SELECT thread,author,count(*) FROM replies WHERE NOT EXISTS(SELECT 1 FROM thread_rank) GROUP BY thread,author;
  INSERT INTO thread_rank(thread,community,active,time,score,replies) SELECT t.id,t.community,max(t.time,coalesce((SELECT max(time) FROM replies WHERE thread=t.id),0)),t.time,
    coalesce((SELECT sum(value) FROM votes WHERE kind='thread' AND target=t.id),0),(SELECT count(*) FROM replies WHERE thread=t.id)
    FROM threads t WHERE NOT EXISTS(SELECT 1 FROM thread_rank);
  CREATE INDEX IF NOT EXISTS rank_active ON thread_rank(community,active,thread);
  CREATE INDEX IF NOT EXISTS rank_score ON thread_rank(community,score,time,thread);
  CREATE INDEX IF NOT EXISTS open_active ON thread_rank(community,active,thread) WHERE open=1;
  CREATE INDEX IF NOT EXISTS open_replies ON thread_rank(community,replies,active,thread) WHERE open=1;
  CREATE INDEX IF NOT EXISTS people_author ON thread_people(author,thread);
  CREATE TRIGGER IF NOT EXISTS rank_thread AFTER INSERT ON threads BEGIN
    INSERT INTO thread_rank(thread,community,active,time) VALUES(NEW.id,NEW.community,NEW.time,NEW.time);
    INSERT INTO thread_words(rowid,text) VALUES(NEW.id,NEW.title||' '||NEW.body); END;
  CREATE TRIGGER IF NOT EXISTS reword_thread AFTER UPDATE OF title,body ON threads BEGIN
    INSERT INTO thread_words(thread_words,rowid,text) VALUES('delete',OLD.id,OLD.title||' '||OLD.body);
    INSERT INTO thread_words(rowid,text) VALUES(NEW.id,NEW.title||' '||NEW.body); END;
  CREATE TRIGGER IF NOT EXISTS unrank_thread AFTER DELETE ON threads BEGIN
    INSERT INTO thread_words(thread_words,rowid,text) VALUES('delete',OLD.id,OLD.title||' '||OLD.body); END;
  CREATE TRIGGER IF NOT EXISTS rank_reply AFTER INSERT ON replies BEGIN
    UPDATE thread_rank SET active=max(active,NEW.time),replies=replies+1 WHERE thread=NEW.thread;
    INSERT INTO thread_people VALUES(NEW.thread,NEW.author,1) ON CONFLICT DO UPDATE SET n=n+1;
    INSERT INTO reply_words(rowid,text) VALUES(NEW.id,NEW.body); END;
  CREATE TRIGGER IF NOT EXISTS reword_reply AFTER UPDATE OF body ON replies BEGIN
    INSERT INTO reply_words(reply_words,rowid,text) VALUES('delete',OLD.id,OLD.body);
    INSERT INTO reply_words(rowid,text) VALUES(NEW.id,NEW.body); END;
  CREATE TRIGGER IF NOT EXISTS reauthor_reply AFTER UPDATE OF author ON replies WHEN OLD.author<>NEW.author BEGIN
    UPDATE thread_people SET n=n-1 WHERE thread=OLD.thread AND author=OLD.author;
    DELETE FROM thread_people WHERE thread=OLD.thread AND author=OLD.author AND n<1;
    INSERT INTO thread_people VALUES(NEW.thread,NEW.author,1) ON CONFLICT DO UPDATE SET n=n+1; END;
  CREATE TRIGGER IF NOT EXISTS unrank_reply AFTER DELETE ON replies BEGIN
    UPDATE thread_rank SET replies=replies-1 WHERE thread=OLD.thread;
    UPDATE thread_people SET n=n-1 WHERE thread=OLD.thread AND author=OLD.author;
    DELETE FROM thread_people WHERE thread=OLD.thread AND author=OLD.author AND n<1;
    INSERT INTO reply_words(reply_words,rowid,text) VALUES('delete',OLD.id,OLD.body); END;
  CREATE TRIGGER IF NOT EXISTS rank_vote AFTER INSERT ON votes WHEN NEW.kind='thread' BEGIN
    UPDATE thread_rank SET score=score+NEW.value WHERE thread=NEW.target; END;
  CREATE TRIGGER IF NOT EXISTS rerank_vote AFTER UPDATE OF value ON votes WHEN NEW.kind='thread' BEGIN
    UPDATE thread_rank SET score=score+NEW.value-OLD.value WHERE thread=NEW.target; END;
  CREATE TRIGGER IF NOT EXISTS unrank_vote AFTER DELETE ON votes WHEN OLD.kind='thread' BEGIN
    UPDATE thread_rank SET score=score-OLD.value WHERE thread=OLD.target; END;
`;
