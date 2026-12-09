/** Ordered, append-only schema migrations. Never edit a shipped entry; add a new one. */
export const MIGRATIONS: readonly { name: string; sql: string }[] = [
  {
    name: "001_init",
    sql: `
create table analytics_users (
  id serial primary key,
  email text not null unique,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  login_count int not null default 0,
  last_login timestamptz
);
create table analytics_tools (id serial primary key, name text not null unique);
create table analytics_clients (id serial primary key, name text not null unique);

create table usage_hourly (
  hour timestamptz not null,
  env text not null,
  profile text not null,
  user_id int not null references analytics_users(id),
  client_id int not null references analytics_clients(id),
  tool_id int not null references analytics_tools(id),
  calls bigint not null default 0,
  errors bigint not null default 0,
  req_bytes bigint not null default 0,
  resp_bytes bigint not null default 0,
  primary key (hour, env, profile, user_id, client_id, tool_id)
);
create index usage_hourly_env_tool_hour on usage_hourly (env, tool_id, hour);

create table usage_daily (
  day date not null,
  env text not null,
  profile text not null,
  user_id int not null references analytics_users(id),
  client_id int not null references analytics_clients(id),
  tool_id int not null references analytics_tools(id),
  calls bigint not null default 0,
  errors bigint not null default 0,
  req_bytes bigint not null default 0,
  resp_bytes bigint not null default 0,
  primary key (day, env, profile, user_id, client_id, tool_id)
);
create index usage_daily_env_tool_day on usage_daily (env, tool_id, day);

create table logins_daily (
  day date not null,
  env text not null,
  user_id int not null references analytics_users(id),
  logins int not null default 0,
  primary key (day, env, user_id)
);

create table roles (
  user_email text not null,
  role text not null,
  env text not null default '*',
  granted_at timestamptz not null default now(),
  granted_by text not null default 'system',
  primary key (user_email, role, env)
);
insert into roles (user_email, role, env, granted_by)
values ('pradeepcgudipati@gmail.com', 'admin', '*', 'system')
on conflict do nothing;
`,
  },
];
