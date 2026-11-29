/**
 * Built-in strict MySQL 5.7 DDL statements matching `migrations/0001_init_mysql57.sql`
 * so users can initialize all 16 tables (11 Graphiti core + 5 learning & engineering compounding tables)
 * directly from the deployed Worker (`POST /api/init-schema`) without needing a local `mysql` CLI.
 */

export const MYSQL57_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS episodic_nodes (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    name VARCHAR(191) NOT NULL,
    labels_json LONGTEXT NOT NULL,
    source VARCHAR(32) NOT NULL DEFAULT 'text',
    source_description TEXT NOT NULL,
    content LONGTEXT NOT NULL,
    valid_at DATETIME(6) NOT NULL,
    created_at DATETIME(6) NOT NULL,
    entity_edges_json LONGTEXT NOT NULL,
    episode_metadata_json LONGTEXT NULL,
    PRIMARY KEY (uuid),
    KEY idx_episodic_group_valid (group_id, valid_at, created_at),
    KEY idx_episodic_group_created (group_id, created_at),
    KEY idx_episodic_group_source_valid (group_id, source, valid_at),
    FULLTEXT KEY ft_episodic_search (name, content, source_description)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS entity_nodes (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    name VARCHAR(191) NOT NULL,
    labels_json LONGTEXT NOT NULL,
    summary TEXT NOT NULL,
    attributes_json LONGTEXT NOT NULL,
    name_embedding MEDIUMBLOB NULL,
    embedding_dim SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    KEY idx_entity_group_name (group_id, name),
    KEY idx_entity_group_created (group_id, created_at),
    FULLTEXT KEY ft_entity_search (name, summary)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS entity_edges (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    source_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    target_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    name VARCHAR(191) NOT NULL,
    fact TEXT NOT NULL,
    fact_embedding MEDIUMBLOB NULL,
    embedding_dim SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    episodes_json LONGTEXT NOT NULL,
    attributes_json LONGTEXT NOT NULL,
    created_at DATETIME(6) NOT NULL,
    valid_at DATETIME(6) NULL,
    invalid_at DATETIME(6) NULL,
    expired_at DATETIME(6) NULL,
    reference_time DATETIME(6) NULL,
    PRIMARY KEY (uuid),
    KEY idx_edge_group_source (group_id, source_node_uuid),
    KEY idx_edge_group_target (group_id, target_node_uuid),
    KEY idx_edge_pair (group_id, source_node_uuid, target_node_uuid),
    KEY idx_edge_group_name (group_id, name),
    KEY idx_edge_group_valid (group_id, valid_at, invalid_at),
    KEY idx_edge_group_created (group_id, created_at),
    FULLTEXT KEY ft_edge_search (name, fact)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS episodic_edges (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    source_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    target_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    created_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_episodic_edge_pair (group_id, source_node_uuid, target_node_uuid),
    KEY idx_ep_edge_source (group_id, source_node_uuid),
    KEY idx_ep_edge_target (group_id, target_node_uuid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS community_nodes (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    name VARCHAR(191) NOT NULL,
    labels_json LONGTEXT NOT NULL,
    summary TEXT NOT NULL,
    name_embedding MEDIUMBLOB NULL,
    embedding_dim SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    KEY idx_community_group_created (group_id, created_at),
    FULLTEXT KEY ft_community_search (name, summary)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS community_edges (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    source_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    target_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    created_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_community_edge_pair (group_id, source_node_uuid, target_node_uuid),
    KEY idx_comm_edge_source (group_id, source_node_uuid),
    KEY idx_comm_edge_target (group_id, target_node_uuid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS saga_nodes (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    name VARCHAR(191) NOT NULL,
    labels_json LONGTEXT NOT NULL,
    summary TEXT NOT NULL,
    first_episode_uuid CHAR(36) CHARACTER SET ascii NULL,
    last_episode_uuid CHAR(36) CHARACTER SET ascii NULL,
    last_summarized_at DATETIME(6) NULL,
    last_summarized_episode_valid_at DATETIME(6) NULL,
    created_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_saga_group_name (group_id, name),
    KEY idx_saga_group_created (group_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS has_episode_edges (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    source_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    target_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    created_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_has_episode_pair (group_id, source_node_uuid, target_node_uuid),
    KEY idx_has_ep_source (group_id, source_node_uuid),
    KEY idx_has_ep_target (group_id, target_node_uuid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS next_episode_edges (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    source_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    target_node_uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    created_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_next_episode_pair (group_id, source_node_uuid, target_node_uuid),
    KEY idx_next_ep_source (group_id, source_node_uuid),
    KEY idx_next_ep_target (group_id, target_node_uuid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS ingestion_jobs (
    job_id CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    job_type VARCHAR(32) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'queued',
    workflow_instance_id VARCHAR(128) NULL,
    payload_json LONGTEXT NOT NULL,
    result_json LONGTEXT NULL,
    error_message TEXT NULL,
    created_at DATETIME(6) NOT NULL,
    started_at DATETIME(6) NULL,
    completed_at DATETIME(6) NULL,
    PRIMARY KEY (job_id),
    KEY idx_jobs_group_status (group_id, status, created_at),
    KEY idx_jobs_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS ontology_configs (
    group_id VARCHAR(128) NOT NULL,
    entity_types_json LONGTEXT NOT NULL,
    edge_types_json LONGTEXT NOT NULL,
    edge_type_map_json LONGTEXT NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (group_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS agent_skills (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    slug VARCHAR(128) NOT NULL,
    name VARCHAR(191) NOT NULL,
    description TEXT NOT NULL,
    triggers_json LONGTEXT NOT NULL,
    tags_json LONGTEXT NOT NULL,
    content LONGTEXT NOT NULL,
    version INT UNSIGNED NOT NULL DEFAULT 1,
    changelog TEXT NOT NULL,
    history_json LONGTEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    use_count INT UNSIGNED NOT NULL DEFAULT 0,
    success_count INT UNSIGNED NOT NULL DEFAULT 0,
    failure_count INT UNSIGNED NOT NULL DEFAULT 0,
    last_used_at DATETIME(6) NULL,
    embedding MEDIUMBLOB NULL,
    embedding_dim SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_skill_group_slug (group_id, slug),
    KEY idx_skill_group_status_updated (group_id, status, updated_at),
    FULLTEXT KEY ft_skill_search (name, description, content)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS user_profiles (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    category VARCHAR(64) NOT NULL,
    trait_key VARCHAR(128) NOT NULL,
    trait_value TEXT NOT NULL,
    confidence TINYINT UNSIGNED NOT NULL DEFAULT 80,
    evidence_count INT UNSIGNED NOT NULL DEFAULT 1,
    source_note VARCHAR(191) NOT NULL DEFAULT '',
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_profile_group_cat_key (group_id, category, trait_key),
    KEY idx_profile_group_updated (group_id, updated_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS session_digests (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    session_id VARCHAR(128) NOT NULL,
    title VARCHAR(191) NOT NULL,
    summary TEXT NOT NULL,
    transcript_excerpt LONGTEXT NOT NULL,
    key_decisions_json LONGTEXT NOT NULL,
    skills_used_json LONGTEXT NOT NULL,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_session_group_id (group_id, session_id),
    KEY idx_session_group_updated (group_id, updated_at),
    FULLTEXT KEY ft_session_search (title, summary, transcript_excerpt)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS pitfall_records (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    slug VARCHAR(128) NOT NULL,
    title VARCHAR(191) NOT NULL,
    severity VARCHAR(16) NOT NULL DEFAULT 'high',
    symptom TEXT NOT NULL,
    root_cause TEXT NOT NULL,
    anti_pattern TEXT NOT NULL,
    correct_pattern TEXT NOT NULL,
    verify_command VARCHAR(191) NOT NULL DEFAULT '',
    tags_json LONGTEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    hit_count INT UNSIGNED NOT NULL DEFAULT 1,
    embedding MEDIUMBLOB NULL,
    embedding_dim SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_pitfall_group_slug (group_id, slug),
    KEY idx_pitfall_group_status_sev (group_id, status, severity, updated_at),
    FULLTEXT KEY ft_pitfall_search (title, symptom, root_cause, anti_pattern, correct_pattern)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS design_blueprints (
    uuid CHAR(36) CHARACTER SET ascii NOT NULL,
    group_id VARCHAR(128) NOT NULL,
    slug VARCHAR(128) NOT NULL,
    title VARCHAR(191) NOT NULL,
    context TEXT NOT NULL,
    options_considered LONGTEXT NOT NULL,
    decision LONGTEXT NOT NULL,
    guardrails TEXT NOT NULL,
    tags_json LONGTEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    superseded_by VARCHAR(128) NOT NULL DEFAULT '',
    version INT UNSIGNED NOT NULL DEFAULT 1,
    embedding MEDIUMBLOB NULL,
    embedding_dim SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    created_at DATETIME(6) NOT NULL,
    updated_at DATETIME(6) NOT NULL,
    PRIMARY KEY (uuid),
    UNIQUE KEY uq_blueprint_group_slug (group_id, slug),
    KEY idx_blueprint_group_status (group_id, status, updated_at),
    FULLTEXT KEY ft_blueprint_search (title, context, decision, guardrails)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];
