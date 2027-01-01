import { blockDestructiveQaUntilIsolated } from "./disposable-test-db";

// Intentionally fails before a migration, test server, or database connection.
blockDestructiveQaUntilIsolated(process.env);
