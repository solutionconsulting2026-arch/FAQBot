#!/usr/bin/env python3
"""Build an Ambient Flow (schemaType v2) import JSON from a compact spec.

Usage:  python3 build_flow.py specs/<spec>.json  [out_dir]
Output: <out_dir>/<Flow Name>.json  -> paste into  ⋮ > Upload Flow Json
"""
import json, sys, uuid, pathlib

OPENAI_CONN = "575bd0e2-a7bc-48c7-a866-82a556dbd05d"   # re-select after import if stripped
SMTP_CONN = "5ac7c97d-f3ad-4e37-81a4-388abc3cc47a"

APPROVAL = {"approvalMessage": "", "approvalType": "approveAndDisapprove",
            "approveLabel": "Approve", "disapproveLabel": "Decline"}

def uid(): return str(uuid.uuid4())

def fields(pairs):       # [["Label","ApiName"], ...] -> outputFields
    return [{"Text": t, "Value": v, "RowId": v} for t, v in pairs]

def mapping(d):          # {"ApiName": "value"} -> fieldsMapping
    return [{"source": k, "target": v} for k, v in d.items()]

def filters(d):          # {"ApiName": "value"} -> equals filters
    return [{"value": k, "operator": 0, "compareTo": v} for k, v in d.items()]

def llm_node(name, parent, cfg):
    return {"id": uid(), "name": name, "properties": {
        "name": name, "operation": "", "api.openai_Connection": OPENAI_CONN,
        "model": cfg.get("model", "gpt-4o-mini"),
        "temperature": cfg.get("temperature", 0.3), "maxTokens": 10000},
        "type": "ai.openai.llm", "typeVersion": "1", "position": [0, 0], "parentId": parent}

def tool_node(t, parent):
    k, name = t["kind"], t["name"]
    p = {"name": name, "operation": "", "requireApproval": t.get("approval", False), **APPROVAL}
    if k == "fetch":
        typ = "base.businessnext.fetchObject.tool"
        p.update(filterByItemId=False, itemId="", itemType=t["itemType"],
                 filters=filters(t.get("filters", {})), outputFields=fields(t.get("outputFields", [])))
    elif k == "create":
        typ = "base.businessnext.createObject.tool"
        p.update(itemType=t["itemType"], fieldsMapping=mapping(t.get("fields", {})),
                 layoutId={"Text": t["layout"][0], "Value": t["layout"][1], "RowId": str(t["layout"][1])})
    elif k == "update":
        typ = "base.businessnext.updateObject.tool"
        p.update(itemId=t.get("itemId", "={{$ai('ID')}}"), itemType=t["itemType"],
                 fieldsMapping=mapping(t.get("fields", {})))
    elif k == "rag":
        typ = "businessnext.ragTool.tool"
        p.update(ragSource=str(t["ragSource"]), metadataFilter="{}")
    elif k == "email":
        typ = "base.sendEmail.tool"
        p.update(operation="send", smtp_Connection=SMTP_CONN, to=t.get("to", "={{$ai('To')}}"),
                 subject="={{$ai()}}", body="={{$ai()}}", isHtml=t.get("isHtml", False),
                 cc="", bcc="", attachments=[{"binaryKeyId": ""}], responseType="approval")
    else:
        raise ValueError(f"unknown tool kind: {k}")
    return {"id": uid(), "name": name, "properties": p, "type": typ,
            "typeVersion": "1", "position": [0, 0], "parentId": parent}

def agent_props(a, root=False):
    p = {"name": a["name"], "operation": "", "prompt": "", "role": a.get("role", ""),
         "systemMessage": a.get("systemMessage", ""), "maxIterations": a.get("maxIterations", 3),
         "maxSteps": a.get("maxSteps", 20), "allowUserInput": a.get("askUser", False),
         "requestMissingInput": a.get("askUser", False), "isGuardRail": False,
         "isStreamMode": False, "outputParser": {}}
    if root:
        p.update(memory={"storageType": "window", "sessionKey": "", "windowLength": 50},
                 starterPrompts=a.get("starterPrompts", []))
    else:
        p.update(requireApproval=False, **APPROVAL, memory={})
    return p

def build(spec):
    nodes, edges, n = {}, {}, [0]

    def next_llm():
        name = "OpenAI LLM Model" + (f" {n[0]}" if n[0] else ""); n[0] += 1; return name

    def edge(src, dst, conn):
        edges[src] = {conn: {"outputs": [{"connections": [
            {"toNode": dst, "connection": conn, "toIndex": 0}]}]}}

    root = spec["root"]; rid = uid(); lname = next_llm(); llm = llm_node(lname, rid, root)
    nodes[root["name"]] = {"id": rid, "name": root["name"], "properties": agent_props(root, True),
                           "type": "ai.agent.ambient", "typeVersion": "1",
                           "position": [600, 0], "childNodes": {"llm": [llm["id"]]}}
    nodes[lname] = llm; edge(lname, root["name"], "llm")

    subs = spec.get("agents", [])
    for i, a in enumerate(subs):
        aid = uid(); lname = next_llm(); llm = llm_node(lname, aid, a)
        tools = [tool_node(t, aid) for t in a.get("tools", [])]
        x = 600 + (i - (len(subs) - 1) / 2) * 340
        nodes[a["name"]] = {"id": aid, "name": a["name"], "properties": agent_props(a),
                            "type": "ai.agent.tool", "typeVersion": "1",
                            "position": [x, 420 + (i % 2) * 120],
                            "childNodes": {"llm": [llm["id"]], "tool": [t["id"] for t in tools]}}
        edge(a["name"], root["name"], "agent")
        nodes[lname] = llm; edge(lname, a["name"], "llm")
        for t in tools:
            if t["name"] in nodes:
                raise ValueError(f"duplicate node name: {t['name']}")
            nodes[t["name"]] = t; edge(t["name"], a["name"], "tool")

    return {"id": uid(), "name": spec["name"], "schemaType": "v2", "nodes": nodes,
            "edges": edges, "settings": {"retention": {"type": "ALWAYS"}}}

if __name__ == "__main__":
    spec = json.loads(pathlib.Path(sys.argv[1]).read_text())
    out = pathlib.Path(sys.argv[2] if len(sys.argv) > 2 else pathlib.Path(__file__).parent / "out")
    out.mkdir(parents=True, exist_ok=True)
    flow = build(spec)
    path = out / f"{spec['name'].replace(' ', '_')}.json"
    path.write_text(json.dumps(flow, ensure_ascii=False, separators=(",", ":")))
    print(f"{path}  ({len(flow['nodes'])} nodes, {len(flow['edges'])} edges)")
