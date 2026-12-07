-- Publishers who asked to stay listed but out of the corpus, by domain.
--
-- feeds.dataset_opt_out is per feed, so it only covers the feeds that exist on
-- the day a publisher writes in. A request usually names the whole site ("all
-- language versions, feeds, posts and extracts"), and discovery or a later
-- submission can add another feed on the same domain. Every feed insert path
-- reads this table and sets dataset_opt_out on a matching feed as it is
-- created. A row covers the host and every subdomain of it.

create table if not exists corpus_opt_out_hosts (
  -- Lower-case hostname without a leading "www.".
  host          text primary key,
  reason        text,
  requested_by  text,
  created_at    text not null
);
