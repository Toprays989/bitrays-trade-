CREATE INDEX desk_active_peer_lookup ON desk_plans(owner,account,symbol,id) WHERE active=1;
