-- V2 self declaration. No backfill, flag changes or writes to hours or bookings.
-- The crew query and office restore already use standing removals. A declaration
-- is distinguished by removed_by = user_id and a leave_claim audit event.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.group_did_not_work(p_group_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  g public.group_work_orders%ROWTYPE;
  prior_actor uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.feature_flags WHERE flag_name='group_work_order_v1' AND enabled) THEN
    RAISE EXCEPTION 'group_work_order_disabled' USING ERRCODE='23514';
  END IF;
  SELECT * INTO g FROM public.group_work_orders WHERE id=p_group_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'group_not_on_job' USING ERRCODE='23514'; END IF;
  PERFORM public.group_work_order_lock_job(g.job_id);
  SELECT * INTO g FROM public.group_work_orders WHERE id=p_group_id FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.users WHERE id=p_actor AND org_id=g.org_id) THEN
    RAISE EXCEPTION 'group_not_on_job' USING ERRCODE='23514';
  END IF;
  IF g.status='void' THEN RAISE EXCEPTION 'group_work_order_void' USING ERRCODE='23514'; END IF;
  IF g.split_frozen_at IS NOT NULL OR EXISTS (SELECT 1 FROM public.group_work_order_shares WHERE group_id=g.id) THEN
    RAISE EXCEPTION 'group_split_frozen' USING ERRCODE='23514';
  END IF;
  SELECT removed_by INTO prior_actor FROM public.group_work_order_crew_removals
    WHERE group_id=g.id AND user_id=p_actor AND restored_at IS NULL;
  IF FOUND THEN
    IF prior_actor=p_actor THEN RETURN jsonb_build_object('ok',true,'group_id',g.id); END IF;
    RAISE EXCEPTION 'group_member_removed_by_office' USING ERRCODE='23514';
  END IF;
  -- A live booking can hold the split even before this person joins.
  IF NOT EXISTS (SELECT 1 FROM public.group_work_order_crew(ARRAY[g.job_id]) WHERE user_id=p_actor) THEN
    RAISE EXCEPTION 'group_not_on_job' USING ERRCODE='23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.group_work_order_time_entries WHERE group_id=g.id AND user_id=p_actor) THEN
    RAISE EXCEPTION 'group_has_hours' USING ERRCODE='23514';
  END IF;
  INSERT INTO public.group_work_order_crew_removals(group_id,job_id,user_id,removed_by)
    VALUES(g.id,g.job_id,p_actor,p_actor);
  DELETE FROM public.group_work_order_participants WHERE group_id=g.id AND user_id=p_actor;
  -- A crew change invalidates earlier confirmations exactly like an office removal.
  UPDATE public.group_work_orders SET hours_changed_at=clock_timestamp() WHERE id=g.id;
  INSERT INTO public.group_work_order_events(group_id,job_id,action,actor_user_id,detail)
    VALUES(g.id,g.job_id,'leave_claim',p_actor,jsonb_build_object('reason','Did not work on this job'));
  RETURN jsonb_build_object('ok',true,'group_id',g.id);
END $$;
REVOKE ALL ON FUNCTION public.group_did_not_work(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.group_did_not_work(uuid,uuid) TO service_role;

-- Existing BEFORE triggers lock the group row. A stale join or hours request
-- queued behind the declaration must not silently put the person back. Office
-- restore ends the exclusion before inserting the participant again.
CREATE OR REPLACE FUNCTION public.group_check_self_exclusion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.group_work_order_crew_removals
      WHERE group_id=NEW.group_id AND user_id=NEW.user_id AND removed_by=NEW.user_id AND restored_at IS NULL) THEN
    RAISE EXCEPTION 'group_did_not_work' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.group_check_self_exclusion() FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE TRIGGER group_check_self_exclusion AFTER INSERT ON public.group_work_order_participants
  FOR EACH ROW EXECUTE FUNCTION public.group_check_self_exclusion();
CREATE OR REPLACE TRIGGER group_check_self_exclusion AFTER INSERT ON public.group_work_order_time_entries
  FOR EACH ROW EXECUTE FUNCTION public.group_check_self_exclusion();
