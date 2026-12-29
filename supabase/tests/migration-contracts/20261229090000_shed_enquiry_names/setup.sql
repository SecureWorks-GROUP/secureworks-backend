-- The original Sheds cases supply the table, flags, roles and delivery functions.
-- Exercise the upgrade against a historical record with an unknown name boundary.
INSERT INTO public.shed_enquiries (submission_id, name, phone, street_address, suburb, delivery_status)
VALUES ('db92abeb-051e-4cfb-abac-839db0e4b481', 'Old Compound Name', '+61491570006', '1 Test Street', 'Perth', 'delivered')
ON CONFLICT (submission_id) DO NOTHING;
