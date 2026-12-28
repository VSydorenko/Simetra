-- Нова ставка рахується від тієї, що діяла до документа. Межа зрізу — сам
-- документ, тож повторне проведення не індексує власний результат. `LATERAL` з
-- `LIMIT` дає зрізу ключ договору: без нього кожне проведення читало б усю
-- історію ставок. Договір без попередньої ставки запису не дістає.
-- @movements ContractRates
SELECT d.date, c.contract_id, pg_catalog.round(r.rate * (1 + d.percent / 100), 6)
FROM app.rate_indexation d
JOIN app.rate_indexation_contracts c ON c.parent_id = d.id
CROSS JOIN LATERAL (
  SELECT s.rate
  FROM app.contract_rates_slice_last(d.date, 'rate_indexation', d.id) s
  WHERE s.org_id = d.org_id AND s.contract_id = c.contract_id
  LIMIT 1
) r
WHERE d.id = p_document_id
ORDER BY c.line_number
-- @end
