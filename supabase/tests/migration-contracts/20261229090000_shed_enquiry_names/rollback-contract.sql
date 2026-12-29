BEGIN;
DO $contract$
DECLARE
  answer jsonb;
BEGIN
  UPDATE public.feature_flags SET enabled = true WHERE flag_name = 'sheds_enquiry_v1';
  answer := public.submit_shed_enquiry(jsonb_build_object('submission_id', gen_random_uuid(),
    'name', 'Old Contract', 'phone', '+61491570008', 'street_address', '1 Test Street', 'suburb', 'Perth'), NULL);
  IF answer->>'status' IS DISTINCT FROM 'saved' OR
     NOT EXISTS (SELECT 1 FROM public.shed_enquiries WHERE id = (answer->>'id')::uuid AND name = 'Old Contract') OR
     NOT EXISTS (SELECT 1 FROM public.shed_enquiries WHERE submission_id = 'db92abeb-051e-4cfb-abac-839db0e4b481'
                 AND name = 'Old Compound Name') OR
     NOT EXISTS (SELECT 1 FROM public.shed_enquiries WHERE submission_id = 'b711079e-550f-4943-899a-17f3813181dc'
                 AND first_name = 'Mary Jane' AND last_name = 'de la Cruz') THEN
    RAISE EXCEPTION 'rollback lost historical data or the previous save contract';
  END IF;
END $contract$;
ROLLBACK;
