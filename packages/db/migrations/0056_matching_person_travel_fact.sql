-- Person travel facts read during publication (rider facts, ride-along supplement, the local
-- person-source selection). The readers existed before this table did, so publication failed
-- closed on every database. Same shape and rules as the other matching source facts (0023, 0054):
-- the application may read its own ward's rows and can never write them.
-- NULL or 'unknown' means not known; an explicit 'none' needs a real source row.
CREATE TABLE public.matching_person_travel_fact (
 tenant_id uuid NOT NULL,
 person_id uuid NOT NULL,
 revision bigint NOT NULL CHECK (revision>0),
 source_ref text NOT NULL CHECK (btrim(source_ref)<>''),
 qualification text NOT NULL CHECK (qualification IN ('synthetic-fixture','accepted-configuration')),
 profile_revision integer NOT NULL CHECK (profile_revision>=1),
 restraint_state text NOT NULL CHECK (restraint_state IN ('unknown','none','declared')),
 restraint_kind text CHECK (restraint_kind IN ('infant_seat','convertible_seat','booster_seat')),
 restraint_supplied_by text CHECK (restraint_supplied_by IN ('rider','vehicle')),
 seat_occupying_equipment integer CHECK (seat_occupying_equipment>=0),
 travel_needs jsonb CHECK (travel_needs IS NULL OR jsonb_typeof(travel_needs)='array'),
 effective_from timestamptz NOT NULL,
 effective_to timestamptz NOT NULL,
 revoked_at timestamptz,
 PRIMARY KEY (tenant_id,person_id,revision),
 FOREIGN KEY (tenant_id,person_id) REFERENCES public.people_profile(tenant_id,person_id),
 CHECK ((restraint_state='declared')=(restraint_kind IS NOT NULL) AND (restraint_state='declared')=(restraint_supplied_by IS NOT NULL)),
 CHECK (isfinite(effective_from) AND isfinite(effective_to) AND effective_from<effective_to),
 CHECK (revoked_at IS NULL OR isfinite(revoked_at)),
 EXCLUDE USING gist (tenant_id WITH =,person_id WITH =,tstzrange(effective_from,effective_to,'[)') WITH &&) WHERE (revoked_at IS NULL)
);
ALTER TABLE public.matching_person_travel_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.matching_person_travel_fact FORCE ROW LEVEL SECURITY;
CREATE POLICY matching_person_travel_fact_read ON public.matching_person_travel_fact FOR SELECT TO seats_app
 USING (tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
REVOKE ALL ON public.matching_person_travel_fact FROM PUBLIC,seats_app,seats_worker;
GRANT SELECT ON public.matching_person_travel_fact TO seats_app;
