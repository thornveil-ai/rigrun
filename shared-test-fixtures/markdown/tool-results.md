# Tool Result Fixtures

The assistant used several tools to gather information.

## Web Search Result

```tool:web_search
{"query": "oil well pressure calculations", "results": [{"title": "API RP 13D", "url": "https://example.com/api-rp-13d", "snippet": "Recommended practice for drilling fluid rheology and hydraulics. Covers hydrostatic pressure calculations, ECD, and surge/swab pressures."}, {"title": "Hydrostatic Pressure Calculator", "url": "https://example.com/calc", "snippet": "Calculate hydrostatic pressure using mud weight and true vertical depth. P = 0.052 * MW * TVD."}, {"title": "Drilling Engineering Formulas", "url": "https://example.com/formulas", "snippet": "Complete reference for drilling calculations including burst, collapse, and tensile ratings."}]}
```

Based on the search results, the standard formula is P = 0.052 * MW * TVD.

## File Read Result

```tool:file_read
{"path": "/home/user/data/well_log.csv", "content": "depth,pressure,temperature\n1000,2340,120\n2000,4680,160\n3000,7020,200\n4000,9360,235\n5000,11700,270"}
```

The well log shows a linear pressure gradient as expected.

## Code Execution Result

```tool:code_exec
{"language": "python", "code": "import numpy as np\ndata = np.array([[1000,2340],[2000,4680],[3000,7020]])\nslope = np.polyfit(data[:,0], data[:,1], 1)[0]\nprint(f'Pressure gradient: {slope:.2f} psi/ft')", "stdout": "Pressure gradient: 2.34 psi/ft", "stderr": "", "exit_code": 0}
```

The computed gradient confirms a 2.34 psi/ft increase.

## Database Query Result

```tool:db_query
{"query": "SELECT well_name, MAX(pressure) as max_psi FROM readings GROUP BY well_name ORDER BY max_psi DESC LIMIT 5", "columns": ["well_name", "max_psi"], "rows": [["Eagle Ford #12", 15230], ["Permian Basin #7", 14890], ["Bakken #3", 13200], ["Marcellus #19", 11450], ["Haynesville #8", 10920]], "row_count": 5, "execution_time_ms": 42}
```

## API Call Result

```tool:api_call
{"method": "GET", "url": "https://api.rigrun.com/v1/wells/well_abc123", "status": 200, "headers": {"content-type": "application/json", "x-request-id": "req_xyz789"}, "body": {"id": "well_abc123", "name": "Test Well Alpha", "status": "active", "location": {"lat": 31.9686, "lng": -99.9018}, "current_depth_ft": 8500, "target_depth_ft": 12000}}
```

The well is currently at 8,500 ft with a target depth of 12,000 ft.

## Empty Tool Result

```tool:web_search
{"query": "nonexistent query with no results", "results": []}
```

No results were found for that query.

## Tool Error Result

```tool:code_exec
{"language": "python", "code": "import nonexistent_module", "stdout": "", "stderr": "ModuleNotFoundError: No module named 'nonexistent_module'", "exit_code": 1}
```

The code execution failed because the module is not installed.
