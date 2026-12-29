BEGIN;
\ir ../20261117171901_group_inclusive_pay_basis/fixture.sql
DO $$
DECLARE
  grp uuid := pg_temp.zztest_group_fixture();
  office uuid := 'f1171901-0000-4000-8000-000000000001';
  a uuid := 'f1171901-0000-4000-8000-000000000002';
  b uuid := 'f1171901-0000-4000-8000-000000000003';
  c uuid := 'f1171901-0000-4000-8000-000000000004';
  job uuid := 'f1171901-0000-4000-8000-000000000101';
  split jsonb;
BEGIN
  IF has_function_privilege('anon','public.group_did_not_work(uuid,uuid)','execute')
     OR has_function_privilege('authenticated','public.group_did_not_work(uuid,uuid)','execute')
     OR NOT has_function_privilege('service_role','public.group_did_not_work(uuid,uuid)','execute') THEN
    RAISE EXCEPTION 'expected service only';
  END IF;
  UPDATE public.feature_flags SET enabled=true WHERE flag_name='group_work_order_v1';
  UPDATE public.feature_flags SET enabled=false WHERE flag_name='group_claim_flow_v1';
  DELETE FROM public.group_work_order_time_entries WHERE group_id=grp AND user_id IN (b,c);
  DELETE FROM public.group_work_order_participants WHERE group_id=grp AND user_id=c;
  INSERT INTO public.job_assignments(id,job_id,user_id,scheduled_date)
    VALUES(gen_random_uuid(),job,b,'2026-11-16'),(gen_random_uuid(),job,c,'2026-11-16');
  BEGIN
    PERFORM public.group_did_not_work(grp,a);
    RAISE EXCEPTION 'saved hours accepted';
  EXCEPTION WHEN check_violation THEN IF SQLERRM <> 'group_has_hours' THEN RAISE; END IF; END;
  BEGIN
    PERFORM public.group_did_not_work(grp,office);
    RAISE EXCEPTION 'unassigned staff accepted';
  EXCEPTION WHEN check_violation THEN IF SQLERRM <> 'group_not_on_job' THEN RAISE; END IF; END;
  PERFORM public.group_did_not_work(grp,b);
  PERFORM public.group_did_not_work(grp,b);
  IF NOT EXISTS (SELECT 1 FROM public.group_work_order_crew(ARRAY[job]) WHERE user_id=c) THEN
    RAISE EXCEPTION 'another booking was excluded';
  END IF;
  PERFORM public.group_did_not_work(grp,c);
  IF (SELECT count(*) FROM public.group_work_order_events WHERE group_id=grp AND action='leave_claim')<>2
     OR (SELECT count(*) FROM public.job_assignments WHERE job_id=job)<>2
     OR (SELECT sum(hours) FROM public.group_work_order_time_entries WHERE group_id=grp) IS DISTINCT FROM 10 THEN
    RAISE EXCEPTION 'audit, bookings or hours wrong';
  END IF;
  BEGIN
    INSERT INTO public.group_work_order_participants(group_id,user_id) VALUES(grp,b);
    RAISE EXCEPTION 'stale join accepted';
  EXCEPTION WHEN check_violation THEN IF SQLERRM <> 'group_did_not_work' THEN RAISE; END IF; END;
  BEGIN
    INSERT INTO public.group_work_order_time_entries(group_id,user_id,work_date,start_time,finish_time,break_minutes,hours)
      VALUES(grp,c,'2026-11-16','07:00','08:00',0,1);
    RAISE EXCEPTION 'stale hours accepted';
  EXCEPTION WHEN check_violation THEN IF SQLERRM <> 'group_did_not_work' THEN RAISE; END IF; END;
  PERFORM public.restore_group_work_order_participant(grp,b,office);
  IF NOT EXISTS (SELECT 1 FROM public.group_work_order_crew(ARRAY[job]) WHERE user_id=b) THEN
    RAISE EXCEPTION 'restore failed';
  END IF;
  PERFORM public.group_did_not_work(grp,b);
  split := public.group_work_order_write_split(grp,true);
  IF jsonb_array_length(split->'shares') IS DISTINCT FROM 1 OR NOT EXISTS (
    SELECT 1 FROM public.group_work_order_shares WHERE group_id=grp AND user_id=a
  ) THEN RAISE EXCEPTION 'expected only the worker to get a share'; END IF;
  BEGIN
    PERFORM public.group_did_not_work(grp,a);
    RAISE EXCEPTION 'frozen group accepted';
  EXCEPTION WHEN check_violation THEN IF SQLERRM <> 'group_split_frozen' THEN RAISE; END IF; END;
END $$;
ROLLBACK;
