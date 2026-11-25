#include <yaml-cpp/yaml.h>

#include "tools/plotter.hpp"

int main(int argc, char ** argv)
{
  if (argc != 2) return 1;
  auto plotter = tools::Plotter::from_config(YAML::Load("{}"), argv[1]);
  plotter.plot({{"test", "telemetry"}});
}
