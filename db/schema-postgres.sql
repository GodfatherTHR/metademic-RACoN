-- RACoN PostgreSQL schema (published copy)
-- Generated from the production dump by keeping DDL only.
-- All live data (API key hashes, nodes, prompts, routing history) was stripped
-- before publishing. Fresh installs create empty tables and generate their own
-- keys/tokens. Do NOT restore production data dumps into a public repo.
--
--
-- PostgreSQL database dump
--


-- Dumped from database version 16.14
-- Dumped by pg_dump version 16.14

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: api_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_keys (
    id character varying(32) NOT NULL,
    name character varying(128) NOT NULL,
    prefix character varying(16) NOT NULL,
    key_hash character varying(64) NOT NULL,
    scopes character varying(128) NOT NULL,
    rate_limit_per_min integer NOT NULL,
    created_at timestamp with time zone NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone
);


--
-- Name: audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_events (
    id integer NOT NULL,
    "timestamp" timestamp with time zone NOT NULL,
    event_type character varying(64) NOT NULL,
    severity character varying(16) NOT NULL,
    details_json text NOT NULL
);


--
-- Name: audit_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.audit_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: audit_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.audit_events_id_seq OWNED BY public.audit_events.id;


--
-- Name: benchmark_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.benchmark_runs (
    id character varying(64) NOT NULL,
    "timestamp" timestamp with time zone NOT NULL,
    scenario character varying(128) NOT NULL,
    objective character varying(64) NOT NULL,
    mode character varying(32) NOT NULL,
    winner character varying(64),
    score double precision,
    duration_ms double precision NOT NULL,
    success boolean NOT NULL
);


--
-- Name: inference_tasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inference_tasks (
    id character varying(64) NOT NULL,
    model_name character varying(128) NOT NULL,
    status character varying(32) NOT NULL,
    prompt text NOT NULL,
    response text,
    assigned_node_id character varying(64),
    created_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    error text
);


--
-- Name: models; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.models (
    id character varying(64) NOT NULL,
    name character varying(128) NOT NULL,
    runtime character varying(64) NOT NULL,
    format character varying(32) NOT NULL,
    size_bytes bigint,
    is_loaded boolean NOT NULL,
    details_json text
);


--
-- Name: node_capabilities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.node_capabilities (
    id integer NOT NULL,
    node_id character varying(64) NOT NULL,
    cpu_name character varying(128) NOT NULL,
    cpu_cores integer NOT NULL,
    ram_total_mb double precision NOT NULL,
    ram_available_mb double precision NOT NULL,
    gpu_name character varying(128),
    gpu_vram_mb double precision,
    runtimes_json text NOT NULL,
    os_name character varying(128),
    rpc_endpoint character varying(128),
    models_json text,
    features_json text
);


--
-- Name: node_capabilities_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.node_capabilities_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: node_capabilities_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.node_capabilities_id_seq OWNED BY public.node_capabilities.id;


--
-- Name: nodes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.nodes (
    id character varying(64) NOT NULL,
    name character varying(128) NOT NULL,
    is_local boolean NOT NULL,
    status character varying(32) NOT NULL,
    host character varying(128) NOT NULL,
    port integer NOT NULL,
    registered_at timestamp with time zone NOT NULL,
    last_heartbeat timestamp with time zone NOT NULL
);


--
-- Name: orchestration_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orchestration_events (
    id integer NOT NULL,
    job_id character varying(64) NOT NULL,
    task_id character varying(32),
    "timestamp" timestamp with time zone NOT NULL,
    event_type character varying(48) NOT NULL,
    level character varying(16) NOT NULL,
    message text NOT NULL,
    detail_json text NOT NULL
);


--
-- Name: orchestration_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.orchestration_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: orchestration_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.orchestration_events_id_seq OWNED BY public.orchestration_events.id;


--
-- Name: orchestration_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orchestration_jobs (
    id character varying(64) NOT NULL,
    name character varying(160) NOT NULL,
    prompt text NOT NULL,
    model_name character varying(128) NOT NULL,
    status character varying(32) NOT NULL,
    requested_mode character varying(16) NOT NULL,
    execution_mode character varying(16),
    planner_mode character varying(32),
    plan_json text,
    result_text text,
    error text,
    created_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    duration_ms double precision NOT NULL,
    max_tokens integer NOT NULL,
    max_parallel_tasks integer NOT NULL,
    tasks_total integer NOT NULL,
    tasks_completed integer NOT NULL,
    tasks_failed integer NOT NULL
);


--
-- Name: orchestration_tasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orchestration_tasks (
    job_id character varying(64) NOT NULL,
    task_id character varying(32) NOT NULL,
    title character varying(160) NOT NULL,
    instruction text NOT NULL,
    depends_on_json text NOT NULL,
    state character varying(24) NOT NULL,
    worker_id character varying(128),
    attempts integer NOT NULL,
    output text,
    error text,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    duration_ms double precision NOT NULL,
    max_tokens integer NOT NULL,
    timeout_s double precision NOT NULL,
    retries integer NOT NULL
);


--
-- Name: routing_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.routing_events (
    id integer NOT NULL,
    "timestamp" timestamp with time zone NOT NULL,
    event_type character varying(48) NOT NULL,
    source_node character varying(128) NOT NULL,
    target_node character varying(128) NOT NULL,
    job_id character varying(64),
    task_id character varying(64),
    state character varying(32),
    message text NOT NULL,
    detail_json text NOT NULL
);


--
-- Name: routing_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.routing_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: routing_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.routing_events_id_seq OWNED BY public.routing_events.id;


--
-- Name: scheduler_decisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scheduler_decisions (
    id character varying(64) NOT NULL,
    "timestamp" timestamp with time zone NOT NULL,
    scenario_name character varying(128) NOT NULL,
    objective character varying(64) NOT NULL,
    mode character varying(32) NOT NULL,
    candidate_count integer NOT NULL,
    feasible_count integer NOT NULL,
    chosen_worker_id character varying(64),
    deterministic_choice character varying(64),
    laya_recommendation character varying(64),
    laya_confidence double precision,
    duration_ms double precision NOT NULL,
    fallback_used boolean NOT NULL,
    fallback_reason text
);


--
-- Name: settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.settings (
    key character varying(128) NOT NULL,
    value text NOT NULL,
    updated_at timestamp with time zone NOT NULL
);


--
-- Name: task_transitions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_transitions (
    id integer NOT NULL,
    task_id character varying(64) NOT NULL,
    from_state character varying(32) NOT NULL,
    to_state character varying(32) NOT NULL,
    "timestamp" timestamp with time zone NOT NULL,
    reason text
);


--
-- Name: task_transitions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.task_transitions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: task_transitions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.task_transitions_id_seq OWNED BY public.task_transitions.id;


--
-- Name: worker_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.worker_sessions (
    id character varying(64) NOT NULL,
    node_id character varying(64) NOT NULL,
    status character varying(32) NOT NULL,
    started_at timestamp with time zone NOT NULL,
    stopped_at timestamp with time zone,
    pid integer
);


--
-- Name: audit_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_events ALTER COLUMN id SET DEFAULT nextval('public.audit_events_id_seq'::regclass);


--
-- Name: node_capabilities id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.node_capabilities ALTER COLUMN id SET DEFAULT nextval('public.node_capabilities_id_seq'::regclass);


--
-- Name: orchestration_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orchestration_events ALTER COLUMN id SET DEFAULT nextval('public.orchestration_events_id_seq'::regclass);


--
-- Name: routing_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.routing_events ALTER COLUMN id SET DEFAULT nextval('public.routing_events_id_seq'::regclass);


--
-- Name: task_transitions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_transitions ALTER COLUMN id SET DEFAULT nextval('public.task_transitions_id_seq'::regclass);


--
-- Data for Name: api_keys; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: audit_events; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: benchmark_runs; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: inference_tasks; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: models; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: node_capabilities; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: nodes; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: orchestration_events; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: orchestration_jobs; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: orchestration_tasks; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: routing_events; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: scheduler_decisions; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: settings; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: task_transitions; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Data for Name: worker_sessions; Type: TABLE DATA; Schema: public; Owner: -
--

-- [published schema-only copy: live data rows omitted]


--
-- Name: audit_events_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.audit_events_id_seq', 90, true);


--
-- Name: node_capabilities_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.node_capabilities_id_seq', 8, true);


--
-- Name: orchestration_events_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.orchestration_events_id_seq', 435, true);


--
-- Name: routing_events_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.routing_events_id_seq', 100524, true);


--
-- Name: task_transitions_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.task_transitions_id_seq', 1, false);


--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);


--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);


--
-- Name: benchmark_runs benchmark_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.benchmark_runs
    ADD CONSTRAINT benchmark_runs_pkey PRIMARY KEY (id);


--
-- Name: inference_tasks inference_tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_tasks
    ADD CONSTRAINT inference_tasks_pkey PRIMARY KEY (id);


--
-- Name: models models_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.models
    ADD CONSTRAINT models_pkey PRIMARY KEY (id);


--
-- Name: node_capabilities node_capabilities_node_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.node_capabilities
    ADD CONSTRAINT node_capabilities_node_id_key UNIQUE (node_id);


--
-- Name: node_capabilities node_capabilities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.node_capabilities
    ADD CONSTRAINT node_capabilities_pkey PRIMARY KEY (id);


--
-- Name: nodes nodes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.nodes
    ADD CONSTRAINT nodes_pkey PRIMARY KEY (id);


--
-- Name: orchestration_events orchestration_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orchestration_events
    ADD CONSTRAINT orchestration_events_pkey PRIMARY KEY (id);


--
-- Name: orchestration_jobs orchestration_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orchestration_jobs
    ADD CONSTRAINT orchestration_jobs_pkey PRIMARY KEY (id);


--
-- Name: orchestration_tasks orchestration_tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orchestration_tasks
    ADD CONSTRAINT orchestration_tasks_pkey PRIMARY KEY (job_id, task_id);


--
-- Name: routing_events routing_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.routing_events
    ADD CONSTRAINT routing_events_pkey PRIMARY KEY (id);


--
-- Name: scheduler_decisions scheduler_decisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduler_decisions
    ADD CONSTRAINT scheduler_decisions_pkey PRIMARY KEY (id);


--
-- Name: settings settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.settings
    ADD CONSTRAINT settings_pkey PRIMARY KEY (key);


--
-- Name: task_transitions task_transitions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_transitions
    ADD CONSTRAINT task_transitions_pkey PRIMARY KEY (id);


--
-- Name: worker_sessions worker_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.worker_sessions
    ADD CONSTRAINT worker_sessions_pkey PRIMARY KEY (id);


--
-- Name: ix_api_keys_key_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX ix_api_keys_key_hash ON public.api_keys USING btree (key_hash);


--
-- Name: ix_routing_events_event_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_routing_events_event_type ON public.routing_events USING btree (event_type);


--
-- Name: ix_routing_events_timestamp; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_routing_events_timestamp ON public.routing_events USING btree ("timestamp");


--
-- Name: inference_tasks inference_tasks_assigned_node_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inference_tasks
    ADD CONSTRAINT inference_tasks_assigned_node_id_fkey FOREIGN KEY (assigned_node_id) REFERENCES public.nodes(id) ON DELETE SET NULL;


--
-- Name: node_capabilities node_capabilities_node_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.node_capabilities
    ADD CONSTRAINT node_capabilities_node_id_fkey FOREIGN KEY (node_id) REFERENCES public.nodes(id) ON DELETE CASCADE;


--
-- Name: orchestration_events orchestration_events_job_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orchestration_events
    ADD CONSTRAINT orchestration_events_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.orchestration_jobs(id) ON DELETE CASCADE;


--
-- Name: orchestration_tasks orchestration_tasks_job_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orchestration_tasks
    ADD CONSTRAINT orchestration_tasks_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.orchestration_jobs(id) ON DELETE CASCADE;


--
-- Name: task_transitions task_transitions_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_transitions
    ADD CONSTRAINT task_transitions_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.inference_tasks(id) ON DELETE CASCADE;


--
-- Name: worker_sessions worker_sessions_node_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.worker_sessions
    ADD CONSTRAINT worker_sessions_node_id_fkey FOREIGN KEY (node_id) REFERENCES public.nodes(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--

\unrestrict W5GRhKvxPc9o4AUBhDvdSrB22xaLBfeZuVFJRhlbT73wSNq2FKfnwpjsPs9G7Tg

