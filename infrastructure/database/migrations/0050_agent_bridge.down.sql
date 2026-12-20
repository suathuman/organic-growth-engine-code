SET search_path = oge, public;
DROP TRIGGER IF EXISTS t_guard ON oge.agent_tasks;
DROP FUNCTION IF EXISTS oge.agent_task_guard();
DROP TABLE IF EXISTS oge.agent_task_results;
DROP TABLE IF EXISTS oge.agent_tasks;
DROP TABLE IF EXISTS oge.agent_brand_budgets;
