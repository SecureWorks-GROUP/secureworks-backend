-- A rollback after deployment must not discard submitted name boundaries.
INSERT INTO public.shed_enquiries (submission_id, first_name, last_name, name, phone, street_address, suburb)
VALUES ('b711079e-550f-4943-899a-17f3813181dc', 'Mary Jane', 'de la Cruz', 'Mary Jane de la Cruz',
        '+61491570009', '1 Test Street', 'Perth');
