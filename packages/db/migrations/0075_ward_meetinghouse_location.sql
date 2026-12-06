-- The ward's meetinghouse: its address as text and one map point. All three are optional; a ward
-- with no meetinghouse recorded keeps NULLs. Existing row security and grants on tenant are unchanged.
ALTER TABLE public.tenant
  ADD COLUMN meetinghouse_address text,
  ADD COLUMN meetinghouse_lat double precision,
  ADD COLUMN meetinghouse_lon double precision,
  ADD CONSTRAINT tenant_meetinghouse_address_not_blank CHECK (meetinghouse_address IS NULL OR btrim(meetinghouse_address) <> ''),
  ADD CONSTRAINT tenant_meetinghouse_lat_range CHECK (meetinghouse_lat >= -90 AND meetinghouse_lat <= 90),
  ADD CONSTRAINT tenant_meetinghouse_lon_range CHECK (meetinghouse_lon >= -180 AND meetinghouse_lon <= 180),
  ADD CONSTRAINT tenant_meetinghouse_point_whole CHECK ((meetinghouse_lat IS NULL) = (meetinghouse_lon IS NULL));
