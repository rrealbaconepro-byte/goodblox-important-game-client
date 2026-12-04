
window.PLACE_XML = window.PLACE_XML || {};
window.PLACE_REGISTRY = window.PLACE_REGISTRY || {};

window.PLACE_REGISTRY["NaturalDisasterSurvival"] =
    "places/NaturalDisasterSurvival.rbxl.js";

const xmlEscape = (s) => String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

function vectorTag(name, x, y, z) {
    return `<Vector3 name="${name}"><X>${x}</X><Y>${y}</Y><Z>${z}</Z></Vector3>`;
}

function part(name, x, y, z, sx, sy, sz, color, anchored = true) {
    return `
<Item class="Part">
 <Properties>
  <bool name="Anchored">${anchored}</bool>
  <int name="BrickColor">${color}</int>
  <CoordinateFrame name="CFrame">
   <X>${x}</X><Y>${y}</Y><Z>${z}</Z>
   <R00>1</R00><R01>0</R01><R02>0</R02>
   <R10>0</R10><R11>1</R11><R12>0</R12>
   <R20>0</R20><R21>0</R21><R22>1</R22>
  </CoordinateFrame>
  <bool name="CanCollide">true</bool>
  <string name="Name">${name}</string>
  ${vectorTag("size", sx, sy, sz)}
  <bool name="archivable">true</bool>
 </Properties>
</Item>`;
}

function spawn(name, x, y, z) {
    return `
<Item class="SpawnLocation">
 <Properties>
  <bool name="Anchored">true</bool>
  <int name="BrickColor">23</int>
  <CoordinateFrame name="CFrame">
   <X>${x}</X><Y>${y}</Y><Z>${z}</Z>
   <R00>1</R00><R01>0</R01><R02>0</R02>
   <R10>0</R10><R11>1</R11><R12>0</R12>
   <R20>0</R20><R21>0</R21><R22>1</R22>
  </CoordinateFrame>
  <bool name="CanCollide">true</bool>
  <string name="Name">${name}</string>
  ${vectorTag("size", 8, 1, 8)}
  <bool name="archivable">true</bool>
 </Properties>
</Item>`;
}

const objects = [];

// LOBBY
objects.push(part("LobbyFloor", 0, 5, 0, 100, 2, 100, 194));
objects.push(part("LobbyWall1", 0, 17, -49, 100, 22, 2, 23));
objects.push(part("LobbyWall2", 0, 17, 49, 100, 22, 2, 23));
objects.push(part("LobbyWall3", -49, 17, 0, 2, 22, 100, 23));
objects.push(part("LobbyWall4", 49, 17, 0, 2, 22, 100, 23));

objects.push(spawn("LobbySpawn", 0, 7, 0));

// LOBBY DECORATIONS
objects.push(part("LobbyPlatform", 0, 7, -25, 30, 2, 12, 24));
objects.push(part("LobbyPillar1", -35, 15, -35, 4, 20, 4, 23));
objects.push(part("LobbyPillar2", 35, 15, -35, 4, 20, 4, 23));
objects.push(part("LobbyPillar3", -35, 15, 35, 4, 20, 4, 23));
objects.push(part("LobbyPillar4", 35, 15, 35, 4, 20, 4, 23));

// SURVIVAL ISLAND
objects.push(part("IslandBase", 180, 0, 0, 180, 8, 180, 28));
objects.push(part("IslandGrass", 180, 5, 0, 160, 2, 160, 28));

// BEACH
objects.push(part("Beach1", 180, 6, 82, 130, 2, 25, 5));
objects.push(part("Beach2", 180, 6, -82, 130, 2, 25, 5));

// BUILDINGS
objects.push(part("House1Floor", 145, 12, 0, 30, 2, 25, 194));
objects.push(part("House1Wall1", 145, 22, -12, 30, 20, 2, 21));
objects.push(part("House1Wall2", 130, 22, 0, 2, 20, 25, 21));
objects.push(part("House1Wall3", 160, 22, 0, 2, 20, 25, 21));
objects.push(part("House1Roof", 145, 33, 0, 34, 3, 29, 23));

objects.push(part("TowerBase", 210, 10, 0, 16, 3, 16, 194));
objects.push(part("TowerLevel1", 210, 30, 0, 16, 3, 16, 23));
objects.push(part("TowerLevel2", 210, 50, 0, 16, 3, 16, 23));
objects.push(part("TowerLevel3", 210, 70, 0, 16, 3, 16, 23));
objects.push(part("TowerSupport1", 202, 40, 0, 2, 60, 2, 194));
objects.push(part("TowerSupport2", 218, 40, 0, 2, 60, 2, 194));
objects.push(part("TowerSupport3", 210, 40, -8, 2, 60, 2, 194));
objects.push(part("TowerSupport4", 210, 40, 8, 2, 60, 2, 194));

// BRIDGE
objects.push(part("Bridge", 180, 10, 105, 18, 2, 45, 194));

// SURVIVAL SPAWN
objects.push(spawn("SurvivalSpawn", 180, 8, -50));

// TREES
for (let i = 0; i < 12; i++) {
    const x = 115 + (i % 4) * 35;
    const z = -65 + Math.floor(i / 4) * 55;
    objects.push(part("TreeTrunk" + i, x, 14, z, 5, 18, 5, 192));
    objects.push(part("TreeLeaves" + i, x, 27, z, 15, 12, 15, 28));
}

// SERVER GAME SCRIPT
const serverScript = String.raw`
local Players = game:GetService("Players")
local Debris = game:GetService("Debris")
local Lighting = game:GetService("Lighting")

Players.MaxPlayers = 12

local lobby = workspace:WaitForChild("LobbySpawn")
local island = workspace:WaitForChild("SurvivalSpawn")

local INTERMISSION = 15
local ROUND_LENGTH = 90

local disasters = {
    "TORNADO",
    "EARTHQUAKE",
    "FLOOD",
    "METEOR SHOWER",
    "THUNDERSTORM"
}

local currentHint = Instance.new("Hint")
currentHint.Parent = workspace

local function announce(message)
    currentHint.Text = message
end

local function teleportPlayer(player, target)
    if player.Character then
        local root = player.Character:FindFirstChild("HumanoidRootPart")
        if root then
            root.CFrame = target.CFrame + Vector3.new(0, 5, 0)
        end
    end
end

local function teleportAll(target)
    for _, player in pairs(Players:GetPlayers()) do
        teleportPlayer(player, target)
    end
end

local function setupPlayer(player)
    local stats = Instance.new("Folder")
    stats.Name = "leaderstats"
    stats.Parent = player

    local wins = Instance.new("IntValue")
    wins.Name = "Wins"
    wins.Value = 0
    wins.Parent = stats

    player.CharacterAdded:Connect(function()
        task.wait(1)
        teleportPlayer(player, lobby)
    end)
end

Players.PlayerAdded:Connect(setupPlayer)

for _, player in pairs(Players:GetPlayers()) do
    if not player:FindFirstChild("leaderstats") then
        setupPlayer(player)
    end
end

local function damageNearby(position, radius)
    for _, player in pairs(Players:GetPlayers()) do
        local character = player.Character
        local humanoid = character and character:FindFirstChildOfClass("Humanoid")
        local root = character and character:FindFirstChild("HumanoidRootPart")

        if humanoid and root and humanoid.Health > 0 then
            if (root.Position - position).Magnitude < radius then
                humanoid:TakeDamage(35)
            end
        end
    end
end

local function tornado()
    local funnel = Instance.new("Part")
    funnel.Name = "Tornado"
    funnel.Shape = Enum.PartType.Ball
    funnel.Size = Vector3.new(18, 45, 18)
    funnel.Anchored = true
    funnel.CanCollide = false
    funnel.BrickColor = BrickColor.new("Dark stone grey")
    funnel.Transparency = 0.25
    funnel.Parent = workspace

    local start = os.clock()

    while os.clock() - start < ROUND_LENGTH and funnel.Parent do
        local t = os.clock() - start
        funnel.Position = Vector3.new(
            180 + math.sin(t * 0.7) * 55,
            28,
            math.cos(t * 0.5) * 55
        )
        damageNearby(funnel.Position, 15)
        task.wait(0.7)
    end

    funnel:Destroy()
end

local function earthquake()
    local start = os.clock()

    while os.clock() - start < ROUND_LENGTH do
        for _, player in pairs(Players:GetPlayers()) do
            local character = player.Character
            local humanoid = character and character:FindFirstChildOfClass("Humanoid")

            if humanoid and humanoid.Health > 0 and math.random(1, 8) == 1 then
                humanoid:TakeDamage(15)
            end
        end
        task.wait(2)
    end
end

local function flood()
    local water = Instance.new("Part")
    water.Name = "RisingFlood"
    water.Anchored = true
    water.CanCollide = false
    water.Size = Vector3.new(180, 10, 180)
    water.Position = Vector3.new(180, 5, 0)
    water.BrickColor = BrickColor.new("Bright blue")
    water.Transparency = 0.35
    water.Parent = workspace

    for height = 5, 65, 2 do
        water.Position = Vector3.new(180, height, 0)
        task.wait(0.8)
    end

    for _, player in pairs(Players:GetPlayers()) do
        local character = player.Character
        local humanoid = character and character:FindFirstChildOfClass("Humanoid")
        local root = character and character:FindFirstChild("HumanoidRootPart")

        if humanoid and root and root.Position.Y < water.Position.Y then
            humanoid:TakeDamage(100)
        end
    end

    water:Destroy()
end

local function meteorShower()
    local start = os.clock()

    while os.clock() - start < ROUND_LENGTH do
        local meteor = Instance.new("Part")
        meteor.Name = "Meteor"
        meteor.Shape = Enum.PartType.Ball
        meteor.Size = Vector3.new(7, 7, 7)
        meteor.Position = Vector3.new(
            math.random(100, 260),
            120,
            math.random(-80, 80)
        )
        meteor.BrickColor = BrickColor.new("Bright orange")
        meteor.Material = Enum.Material.Neon
        meteor.Parent = workspace
        meteor.Anchored = false

        meteor.Touched:Connect(function(hit)
            if meteor.Parent then
                damageNearby(meteor.Position, 18)
                meteor:Destroy()
            end
        end)

        Debris:AddItem(meteor, 12)
        task.wait(1.5)
    end
end

local function thunderstorm()
    local start = os.clock()

    Lighting.Brightness = 0.5
    Lighting.FogEnd = 180

    while os.clock() - start < ROUND_LENGTH do
        local x = math.random(100, 260)
        local z = math.random(-80, 80)

        local lightning = Instance.new("Part")
        lightning.Name = "Lightning"
        lightning.Anchored = true
        lightning.CanCollide = false
        lightning.Size = Vector3.new(3, 100, 3)
        lightning.Position = Vector3.new(x, 50, z)
        lightning.Material = Enum.Material.Neon
        lightning.BrickColor = BrickColor.new("Institutional white")
        lightning.Parent = workspace

        damageNearby(Vector3.new(x, 0, z), 12)

        Debris:AddItem(lightning, 0.2)
        task.wait(3)
    end

    Lighting.Brightness = 2
    Lighting.FogEnd = 100000
end

local disasterFunctions = {
    tornado,
    earthquake,
    flood,
    meteorShower,
    thunderstorm
}

local function alivePlayers()
    local alive = {}

    for _, player in pairs(Players:GetPlayers()) do
        local character = player.Character
        local humanoid = character and character:FindFirstChildOfClass("Humanoid")

        if humanoid and humanoid.Health > 0 then
            table.insert(alive, player)
        end
    end

    return alive
end

while true do
    teleportAll(lobby)

    for i = INTERMISSION, 1, -1 do
        announce("NEXT ROUND STARTING IN " .. i .. " SECONDS!")
        task.wait(1)
    end

    if #Players:GetPlayers() == 0 then
        announce("WAITING FOR PLAYERS...")
        task.wait(3)
        continue
    end

    teleportAll(island)

    local index = math.random(1, #disasters)
    local disasterName = disasters[index]

    announce("DISASTER: " .. disasterName .. "! FIND SHELTER!")

    task.spawn(disasterFunctions[index])

    for i = ROUND_LENGTH, 1, -1 do
        if #alivePlayers() == 0 then
            break
        end

        if i % 10 == 0 then
            announce(disasterName .. " - " .. i .. " SECONDS LEFT!")
        end

        task.wait(1)
    end

    for _, player in pairs(alivePlayers()) do
        local stats = player:FindFirstChild("leaderstats")
        local wins = stats and stats:FindFirstChild("Wins")

        if wins then
            wins.Value = wins.Value + 1
        end
    end

    announce("ROUND OVER! SURVIVORS REWARDED!")
    task.wait(5)
end
`;

const scriptXml = `
<Item class="Script">
 <Properties>
  <bool name="Disabled">false</bool>
  <string name="Name">NaturalDisasterController</string>
  <ProtectedString name="Source">${xmlEscape(serverScript)}</ProtectedString>
  <bool name="archivable">true</bool>
 </Properties>
</Item>`;

const workspaceXml = `
<Item class="Workspace" referent="RBX0">
 <Properties>
  <string name="Name">Workspace</string>
  <bool name="archivable">true</bool>
 </Properties>
 ${objects.join("\n")}
</Item>`;

const servicesXml = `
<Item class="Players">
 <Properties>
  <int name="MaxPlayers">12</int>
  <string name="Name">Players</string>
 </Properties>
</Item>
<Item class="Lighting">
 <Properties>
  <string name="Name">Lighting</string>
  <string name="TimeOfDay">14:00:00</string>
  <bool name="archivable">true</bool>
 </Properties>
</Item>
<Item class="ServerScriptService">
 <Properties>
  <string name="Name">ServerScriptService</string>
 </Properties>
 ${scriptXml}
</Item>`;

window.PLACE_XML["NaturalDisasterSurvival"] = `
<roblox xmlns:xmime="http://www.w3.org/2005/05/xmlmime"
 xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
 xsi:noNamespaceSchemaLocation="http://www.roblox.com/roblox.xsd"
 version="4">
 <External>null</External>
 ${workspaceXml}
 ${servicesXml}
</roblox>`;
