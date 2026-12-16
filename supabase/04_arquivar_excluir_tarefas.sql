-- Executar após 02_notificacoes.sql e antes de atualizar o aplicativo.
begin;
alter table public.tasks
    add column if not exists archived boolean not null default false,
    add column if not exists reminders_from timestamptz not null default '-infinity';
alter table public.tasks alter column reminders_from set default now();
grant insert (archived), update (archived), delete on public.tasks to authenticated;
drop policy if exists tasks_delete_own on public.tasks;
create policy tasks_delete_own on public.tasks for delete to authenticated
    using ((select auth.uid()) = user_id);

-- Ao restaurar, só os lembretes futuros voltam a valer.
create or replace function public.resume_task_reminders()
returns trigger language plpgsql set search_path = '' as $$
begin
    new.reminders_from := now();
    return new;
end;
$$;
revoke all on function public.resume_task_reminders() from public;
drop trigger if exists tasks_resume_reminders on public.tasks;
create trigger tasks_resume_reminders before update of archived on public.tasks
    for each row when (old.archived and not new.archived)
    execute function public.resume_task_reminders();

create or replace function public.claim_task_notifications(p_limit integer default 20)
returns table (delivery_id uuid, lease_token uuid, task_id uuid, subscription_id uuid,
               user_id uuid, kind text, due_at timestamptz, endpoint text, p256dh text, auth text)
language plpgsql security definer set search_path = '' as $$
begin
    if p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'Limite de lote inválido'; end if;
    insert into public.task_notification_deliveries (task_id, subscription_id, kind, due_at, scheduled_at)
    select t.id, s.id, k.kind, t.due_at,
           case when k.kind = 'before' then t.due_at - interval '10 minutes' else t.due_at end
    from public.tasks t
    join public.task_push_subscriptions s on s.user_id = t.user_id
    cross join (values ('before'), ('due')) as k(kind)
    where not t.archived and t.completed = false and t.due_at is not null
      and (case when k.kind = 'before' then t.due_at - interval '10 minutes' else t.due_at end)
          between now() - interval '5 minutes' and now()
      and s.created_at <= (case when k.kind = 'before' then t.due_at - interval '10 minutes' else t.due_at end)
      and t.reminders_from <= (case when k.kind = 'before' then t.due_at - interval '10 minutes' else t.due_at end)
      and t.created_at <= (case when k.kind = 'before' then t.due_at - interval '10 minutes' else t.due_at end)
    on conflict on constraint task_notification_delivery_unique do nothing;

    return query
    with picked as (
        select d.id
        from public.task_notification_deliveries d
        join public.tasks t on t.id = d.task_id
        join public.task_push_subscriptions s on s.id = d.subscription_id and s.user_id = t.user_id
        where d.sent_at is null and d.attempts < 3
          and (d.lease_until is null or d.lease_until < now())
          and d.scheduled_at between now() - interval '5 minutes' and now()
          and not t.archived and t.completed = false and t.due_at = d.due_at
          and d.scheduled_at >= t.reminders_from
        order by d.scheduled_at, d.id
        for update of d skip locked limit p_limit
    ), claimed as (
        update public.task_notification_deliveries d
        set lease_token = gen_random_uuid(), lease_until = now() + interval '2 minutes', attempts = d.attempts + 1
        from picked where d.id = picked.id returning d.*
    )
    select d.id, d.lease_token, d.task_id, d.subscription_id, s.user_id,
           d.kind, d.due_at, s.endpoint, s.p256dh, s.auth
    from claimed d join public.task_push_subscriptions s on s.id = d.subscription_id;
end;
$$;
revoke all on function public.claim_task_notifications(integer) from public, anon, authenticated;
grant execute on function public.claim_task_notifications(integer) to service_role;

commit;
